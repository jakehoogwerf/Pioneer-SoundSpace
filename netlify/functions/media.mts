import type { Config, Context } from '@netlify/functions'
import { sql } from 'drizzle-orm'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { supabaseDb as db } from '../../db/supabase.js'

// ── What this does ───────────────────────────────────────────────────
// Lets the teacher upload MP3 and MP4 files straight from their browser into a
// public Supabase Storage bucket. The browser never sends the file through
// Netlify (functions can only take ~6 MB); instead this function checks the
// teacher password and hands back a one-time signed upload link, and the
// browser uploads directly to Supabase with it.
//
// Setup needed (see add-media-uploads.sql, and Netlify > Environment variables):
//   SUPABASE_SERVICE_KEY  the project's secret key (sb_secret_...) or legacy service_role key
//   TEACHER_PASSWORD      the teacher password, in plain text, as a private Netlify setting
//   SUPABASE_URL          optional - worked out from SUPABASE_DB_URL if not set

const BUCKET = 'class-media'
const MAX_FILE_BYTES = 50 * 1024 * 1024          // Supabase's free plan cap per file
const DEFAULT_QUOTA_MB = 950                      // free plan has 1 GB; keep some headroom
const ORPHAN_GRACE_MS = 24 * 3600 * 1000          // never touch files newer than this
const MAX_SWEEP_DELETES = 20                      // blast-radius limit per cleanup
const FAIL_WINDOW = '10 minutes'
const FAIL_LIMIT = 10                             // wrong guesses allowed per window
const OUR_FILE = /^f_[0-9a-f]{20}\.(mp4|mp3)$/   // only files created here are ever swept

const NO_STORE = { 'Cache-Control': 'no-store' }
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: NO_STORE })

// ── configuration ────────────────────────────────────────────────────
function serviceKey(): string | null {
  return process.env.SUPABASE_SERVICE_KEY?.trim() || null
}
function teacherPassword(): string | null {
  return process.env.TEACHER_PASSWORD?.trim() || null
}
// The project URL isn't secret. Use SUPABASE_URL if given, otherwise work it
// out from the database connection string you already have set (its user is
// postgres.<project-ref>, or the host is db.<project-ref>.supabase.co).
function projectUrl(): string | null {
  const explicit = process.env.SUPABASE_URL?.trim()
  if (explicit) return explicit.replace(/\/+$/, '')
  const raw = process.env.SUPABASE_DB_URL
  if (!raw) return null
  try {
    const u = new URL(raw)
    const byUser = /^postgres\.([a-z0-9]+)$/i.exec(decodeURIComponent(u.username))
    const byHost = /^db\.([a-z0-9]+)\.supabase\.co$/i.exec(u.hostname)
    const ref = byUser?.[1] ?? byHost?.[1]
    return ref ? `https://${ref}.supabase.co` : null
  } catch { return null }
}
function missingConfig(): string[] {
  const missing: string[] = []
  if (!serviceKey()) missing.push('SUPABASE_SERVICE_KEY')
  if (!teacherPassword()) missing.push('TEACHER_PASSWORD')
  if (!projectUrl()) missing.push('SUPABASE_URL')
  return missing
}

// ── Supabase Storage REST calls (same requests supabase-js sends) ────────
// New-style secret keys (sb_secret_...) are not JWTs and must be sent ONLY
// in the apikey header; legacy JWT keys are also sent as a Bearer token.
async function storage(pathAndQuery: string, init: RequestInit = {}): Promise<Response> {
  const key = serviceKey()!
  const headers: Record<string, string> = { apikey: key, ...((init.headers as Record<string, string>) || {}) }
  if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`
  return fetch(`${projectUrl()}/storage/v1${pathAndQuery}`, { ...init, headers })
}
function storageJson(pathAndQuery: string, method: string, body: unknown): Promise<Response> {
  return storage(pathAndQuery, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
}

type StoredFile = { name: string; createdAt: number; size: number }

async function listFiles(): Promise<StoredFile[]> {
  const out: StoredFile[] = []
  for (let offset = 0; offset < 5000; offset += 1000) {
    const res = await storageJson(`/object/list/${BUCKET}`, 'POST', {
      prefix: '', limit: 1000, offset, sortBy: { column: 'name', order: 'asc' },
    })
    if (!res.ok) throw new Error(`storage list failed (${res.status})`)
    const page = (await res.json()) as any[]
    for (const o of page) {
      if (o && o.id && typeof o.name === 'string') {
        out.push({ name: o.name, createdAt: Date.parse(o.created_at) || 0, size: Number(o.metadata?.size ?? 0) })
      }
    }
    if (page.length < 1000) break
  }
  return out
}

function rowsOf(res: unknown): any[] {
  if (Array.isArray(res)) return res as any[]
  const r = (res as any)?.rows
  return Array.isArray(r) ? r : []
}
function normalizeSongs(value: unknown): { id?: string; src?: string }[] {
  let v: unknown = value
  if (typeof v === 'string') { try { v = JSON.parse(v) } catch { return [] } }
  return Array.isArray(v) ? (v as any[]) : []
}

// Files nobody's playlist refers to any more (song deleted, "clear
// playlist", or an upload that was never added) are deleted here, so
// removing songs really does free up the storage. Careful by design:
//  - only files THIS feature created (the f_<hex>.mp4 / .mp3 naming) are eligible,
//  - nothing newer than 24h is touched (an upload may be mid-way through),
//  - if the playlists can't be read, or there are none at all, nothing is
//    deleted (an empty/failed read must never look like "nothing is used"),
//  - at most a few files are removed per call.
async function sweepOrphans(files: StoredFile[]): Promise<{ swept: string[]; remaining: StoredFile[] }> {
  const rows = rowsOf(await db.execute(sql`select songs from class_playlists`))
  if (!rows.length) return { swept: [], remaining: files }
  const referenced = new Set<string>()
  for (const r of rows) for (const s of normalizeSongs(r.songs)) if (s && typeof s.id === 'string' && s.src) referenced.add(s.id)

  const now = Date.now()
  const orphans = files
    .filter((f) => OUR_FILE.test(f.name) && !referenced.has(f.name.replace(/\.(mp4|mp3)$/, '')) && now - f.createdAt > ORPHAN_GRACE_MS)
    .slice(0, MAX_SWEEP_DELETES)
  if (!orphans.length) return { swept: [], remaining: files }

  const res = await storageJson(`/object/${BUCKET}`, 'DELETE', { prefixes: orphans.map((o) => o.name) })
  if (!res.ok) throw new Error(`storage delete failed (${res.status})`)
  const gone = new Set(orphans.map((o) => o.name))
  return { swept: [...gone], remaining: files.filter((f) => !gone.has(f.name)) }
}

// ── password check with a guess limit ────────────────────────────────
function safeEqual(a: string, b: string): boolean {
  const A = Buffer.from(a), B = Buffer.from(b)
  return A.length === B.length && timingSafeEqual(A, B)
}
async function authorize(password: unknown): Promise<'ok' | 'wrong' | 'locked'> {
  const failures = Number(rowsOf(await db.execute(sql`
    select count(*)::int as n from media_auth_failures where at > now() - interval '10 minutes'`))[0]?.n ?? 0)
  if (failures >= FAIL_LIMIT) return 'locked' // refuse to even evaluate guesses while locked
  const expected = teacherPassword()
  if (typeof password === 'string' && expected && safeEqual(password.trim(), expected)) return 'ok'
  await db.execute(sql`insert into media_auth_failures default values`)
  if (Math.random() < 0.05) {
    try { await db.execute(sql`delete from media_auth_failures where at < now() - interval '1 day'`) } catch { /* housekeeping only */ }
  }
  return 'wrong'
}

function dbErrorCode(e: unknown): string {
  const parts: string[] = []
  let cur: any = e
  for (let i = 0; cur && i < 6; i++) { if (cur.message) parts.push(String(cur.message)); if (cur.code) parts.push(String(cur.code)); cur = cur.cause }
  return /does not exist|42P01/i.test(parts.join(' | ')) ? 'table_missing' : 'unavailable'
}

// What kind of file is this? The browser's reported type wins; if it's blank
// or unhelpful (common on Windows), fall back to the file extension.
type Kind = 'mp3' | 'mp4'
function kindOf(type: string, filename: string): Kind | null {
  if (/^audio\/(mpeg|mp3|mpeg3|x-mpeg|x-mp3)$/i.test(type)) return 'mp3'
  if (/^(video|audio)\/mp4$/i.test(type)) return 'mp4'
  if (/\.mp3$/i.test(filename)) return 'mp3'
  if (/\.mp4$/i.test(filename)) return 'mp4'
  return null
}
// The exact content type the browser must send for each kind - these are the
// only types the bucket allows (see add-media-uploads.sql).
function contentTypeFor(kind: Kind, type: string): string {
  if (kind === 'mp3') return 'audio/mpeg'
  return /^audio\/mp4$/i.test(type) ? 'audio/mp4' : 'video/mp4'
}

const mb = (bytes: number) => Math.round((bytes / 1048576) * 10) / 10
const quotaBytes = () => Math.round((Number(process.env.MEDIA_QUOTA_MB) || DEFAULT_QUOTA_MB) * 1048576)

export default async (req: Request, _context: Context) => {
  const url = new URL(req.url)
  const route = url.pathname.replace(/\/+$/, '')

  // ── GET /api/media?diag=1 : read-only health check ────────────────
  if (req.method === 'GET' && url.searchParams.get('diag') === '1') {
    const key = serviceKey()
    const report: Record<string, unknown> = {
      configured: {
        serviceKey: Boolean(key),
        keyKind: !key ? null : key.startsWith('sb_secret_') ? 'secret_key' : key.startsWith('eyJ') ? 'legacy_service_role' : 'unrecognised',
        teacherPassword: Boolean(teacherPassword()),
        projectUrl: projectUrl(), // not secret: it's the same address that appears in every public file link
      },
      missing: missingConfig(),
    }
    try { await db.execute(sql`select 1 from media_auth_failures limit 1`); report.authTableOk = true }
    catch (e) { report.authTableOk = false; report.authTableError = dbErrorCode(e) }

    if (!missingConfig().length) {
      try {
        const b = await storage(`/bucket/${BUCKET}`)
        if (b.ok) {
          const info = (await b.json()) as any
          const allowed: string[] | null = Array.isArray(info.allowed_mime_types) ? info.allowed_mime_types : null
          report.bucket = {
            exists: true, public: Boolean(info.public),
            fileSizeLimitMB: info.file_size_limit ? mb(info.file_size_limit) : null,
            allowedTypes: allowed,
            acceptsMp3: !allowed || allowed.includes('audio/mpeg'),
            acceptsMp4: !allowed || allowed.includes('video/mp4'),
          }
          const files = await listFiles()
          report.usage = { files: files.length, usedMB: mb(files.reduce((n, f) => n + f.size, 0)), quotaMB: mb(quotaBytes()) }
        } else {
          report.bucket = { exists: false, status: b.status }
        }
      } catch (e) {
        console.error('media diag failed', e)
        report.bucket = { error: 'could_not_reach_storage' }
      }
    }
    report.ok = !missingConfig().length && report.authTableOk === true && (report.bucket as any)?.exists === true && (report.bucket as any)?.public === true && (report.bucket as any)?.acceptsMp3 === true && (report.bucket as any)?.acceptsMp4 === true
    return json(report, report.ok ? 200 : 503)
  }

  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 })

  let body: any
  try { body = await req.json() } catch { return new Response('Invalid JSON', { status: 400 }) }

  const missing = missingConfig()
  if (missing.length) return json({ error: 'not_configured', missing }, 503)

  // ── POST /api/media/selftest : end-to-end check of the whole path ─────
  if (route.endsWith('/selftest')) {
    try {
      const auth = await authorize(body?.password)
      if (auth === 'locked') return json({ error: 'locked' }, 429)
      if (auth === 'wrong') return json({ error: 'wrong_password' }, 401)
    } catch (e) { console.error('media selftest auth failed', e); return json({ error: dbErrorCode(e) }, 503) }

    const steps: { step: string; ok: boolean; detail?: string }[] = []
    const record = (step: string, ok: boolean, detail?: string) => { steps.push({ step, ok, detail }); return ok }
    try {
      const b = await storage(`/bucket/${BUCKET}`)
      if (!record('Storage bucket "class-media" exists', b.ok, b.ok ? undefined : `HTTP ${b.status} - run add-media-uploads.sql, or check SUPABASE_SERVICE_KEY`)) return json({ ok: false, steps })
      const info = (await b.json()) as any
      record('Bucket is public (so students can play files)', Boolean(info.public), info.public ? undefined : 'the bucket exists but is private - run add-media-uploads.sql again')

      // Try BOTH kinds, each uploaded exactly the way the browser will do it
      // (multipart form, NO secret key). The MP3 test is what catches an
      // older bucket that was set up before MP3 support was added.
      for (const t of [
        { label: 'MP4', ext: 'mp4', type: 'video/mp4' },
        { label: 'MP3', ext: 'mp3', type: 'audio/mpeg' },
      ]) {
        const testName = `selftest_${randomBytes(6).toString('hex')}.${t.ext}`
        const sign = await storageJson(`/object/upload/sign/${BUCKET}/${testName}`, 'POST', {})
        if (!record(`${t.label}: permission to upload granted`, sign.ok, sign.ok ? undefined : `HTTP ${sign.status}`)) continue
        const signed = (await sign.json()) as any

        const form = new FormData()
        form.append('cacheControl', '3600')
        form.append('', new Blob([new Uint8Array(2048)], { type: t.type }))
        const put = await fetch(`${projectUrl()}/storage/v1${signed.url}`, { method: 'PUT', body: form })
        const putText = put.ok ? '' : (await put.text()).slice(0, 140)
        const hint = !put.ok && t.label === 'MP3' && (put.status === 415 || put.status === 400)
          ? ' - the bucket does not allow MP3 yet: run add-media-uploads.sql again' : ''
        if (!record(`${t.label}: test file uploaded the same way the browser will`, put.ok, put.ok ? undefined : `HTTP ${put.status} ${putText}${hint}`)) continue

        const pub = await fetch(`${projectUrl()}/storage/v1/object/public/${BUCKET}/${testName}`)
        record(`${t.label}: test file can be downloaded publicly`, pub.ok && (await pub.arrayBuffer()).byteLength === 2048, pub.ok ? undefined : `HTTP ${pub.status}`)

        const del = await storageJson(`/object/${BUCKET}`, 'DELETE', { prefixes: [testName] })
        record(`${t.label}: test file removed again`, del.ok, del.ok ? undefined : `HTTP ${del.status}`)
      }

      const files = await listFiles()
      record('Storage usage can be read', true, `${files.length} file(s), ${mb(files.reduce((n, f) => n + f.size, 0))} MB used`)
    } catch (e) {
      console.error('media selftest failed', e)
      record('Unexpected error', false, e instanceof Error ? e.message.slice(0, 160) : 'see Netlify function logs')
    }
    return json({ ok: steps.every((s) => s.ok), steps })
  }

  // ── POST /api/media/upload-url : permission to upload one file ────────
  const size = Number(body?.size)
  const filename = typeof body?.filename === 'string' ? body.filename : ''
  const type = typeof body?.type === 'string' ? body.type : ''
  if (!Number.isFinite(size) || size <= 0) return json({ error: 'bad_size' }, 400)
  if (size > MAX_FILE_BYTES) return json({ error: 'too_big', maxMB: mb(MAX_FILE_BYTES) }, 413)
  const kind = kindOf(type, filename)
  if (!kind) return json({ error: 'unsupported_type' }, 415)

  try {
    const auth = await authorize(body?.password)
    if (auth === 'locked') return json({ error: 'locked', minutes: 10 }, 429)
    if (auth === 'wrong') return json({ error: 'wrong_password' }, 401)
  } catch (e) {
    console.error('media auth failed', e)
    return json({ error: dbErrorCode(e) }, 503)
  }

  try {
    let files = await listFiles()
    try { files = (await sweepOrphans(files)).remaining } // best effort - never blocks an upload
    catch (e) { console.error('media sweep skipped', e) }
    const used = files.reduce((n, f) => n + f.size, 0)
    if (used + size > quotaBytes()) {
      return json({ error: 'storage_full', usedMB: mb(used), quotaMB: mb(quotaBytes()) }, 507)
    }

    const id = 'f_' + randomBytes(10).toString('hex') // 22 chars: can never be mistaken for an 11-char YouTube id
    const path = `${id}.${kind}`
    const res = await storageJson(`/object/upload/sign/${BUCKET}/${path}`, 'POST', {})
    if (!res.ok) {
      console.error('media signed url failed', res.status, (await res.text()).slice(0, 200))
      return json({ error: 'storage_error', status: res.status }, 502)
    }
    const signed = (await res.json()) as any
    if (typeof signed?.url !== 'string') return json({ error: 'storage_error' }, 502)

    return json({
      id,
      kind,
      contentType: contentTypeFor(kind, type), // the browser must upload with exactly this type
      uploadUrl: `${projectUrl()}/storage/v1${signed.url}`,
      publicUrl: `${projectUrl()}/storage/v1/object/public/${BUCKET}/${path}`,
      maxBytes: MAX_FILE_BYTES,
      usedMB: mb(used),
      quotaMB: mb(quotaBytes()),
    })
  } catch (e) {
    console.error('media upload-url failed', e)
    return json({ error: 'storage_error' }, 502)
  }
}

export const config: Config = {
  path: ['/api/media', '/api/media/upload-url', '/api/media/selftest'],
  method: ['GET', 'POST'],
}
