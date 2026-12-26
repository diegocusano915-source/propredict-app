-- Persistent freemium API cache (picks/fixtures/odds/news).
-- Run once in the Supabase SQL editor for the ProPredict project.
-- Until this exists the app falls back to memory + local file cache
-- automatically; no code change needed after running it.
create table if not exists public.propredict_cache (
  cache_key  text primary key,
  payload    jsonb not null,
  stored_at  timestamptz not null default now(),
  expires_at timestamptz not null
);

-- Server-only table: enable RLS with no public policies.
-- The app accesses it with the service key, which bypasses RLS.
alter table public.propredict_cache enable row level security;
