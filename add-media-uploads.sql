-- Run this once in Supabase: Dashboard -> SQL Editor -> New query -> paste -> Run
-- Sets up everything MP3 / MP4 uploads need on the Supabase side.
--
-- Safe to run more than once. If you already ran the earlier "add-mp4-uploads.sql",
-- run THIS one too: it adds MP3 support to the bucket that was created back then.

-- 1) The storage bucket for uploaded music files.
--    Public, so students' browsers can play the files; names are random and
--    unguessable. Only MP3 and MP4 files up to 50 MB (the free plan's
--    per-file limit) are accepted.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('class-media', 'class-media', true, 52428800, array['video/mp4', 'audio/mp4', 'audio/mpeg'])
on conflict (id) do update
  set public = true,
      file_size_limit = 52428800,
      allowed_mime_types = array['video/mp4', 'audio/mp4', 'audio/mpeg'];

-- 2) A log of wrong-password attempts, so guessing the upload password can
--    be slowed down (10 wrong guesses locks uploads for 10 minutes).
create table if not exists media_auth_failures (
  id serial primary key,
  at timestamptz not null default now()
);
create index if not exists media_auth_failures_at_idx on media_auth_failures (at);
