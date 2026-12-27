-- Official graded picks (public record). Run once in the Supabase
-- SQL editor for the ProPredict project. Until this exists the app
-- falls back to a local file store automatically; no code change
-- needed after running it. Picks are recorded before kickoff and
-- never edited except grading fields (status/result/final_score).
create table if not exists public.propredict_picks (
  pick_key     text primary key,
  sport        text not null,
  competition  text not null,
  match_id     text not null,
  home_team    text not null,
  away_team    text not null,
  match_date   timestamptz not null,
  market_key   text not null,
  market_label text not null,
  market_group text,
  probability  numeric not null,
  odds         numeric,
  odds_source  text not null default 'model-fair',
  confidence   text,
  sample_size  integer,
  status       text not null default 'pending',
  result       text,
  final_score  text,
  recorded_at  timestamptz not null default now(),
  graded_at    timestamptz
);

create index if not exists propredict_picks_status_idx
  on public.propredict_picks (status, match_date);
create index if not exists propredict_picks_sport_idx
  on public.propredict_picks (sport, match_date desc);

-- Server-only table: enable RLS with no public policies.
-- The app accesses it with the service key, which bypasses RLS.
-- The public record is served through /api/record, never directly.
alter table public.propredict_picks enable row level security;
