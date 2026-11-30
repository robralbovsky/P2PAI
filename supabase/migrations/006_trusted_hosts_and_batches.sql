-- p2pAI — Phase 3: a premium route on vetted hosts, and a half-price Batch API.
-- Paste into Supabase Dashboard → SQL Editor → Run, after 005_host_earnings.sql. Safe to run more than once.
--
-- • nodes.trusted: set by the operator (POST /admin/nodes/:id/trust) after vetting a host. Trusted nodes also
--   serve `<model>:trusted` at 2x the price, of which the host keeps 70% (shared/src/pricing.ts).
-- • batch_files / batches: OpenAI-compatible /v1/files + /v1/batches. Written by the orchestrator only (it
--   connects as the database owner); app users get no access. Files are JSONL text capped at
--   P2P_BATCH_MAX_FILE_BYTES (5 MB default) and deleted after P2P_BATCH_RETENTION_MS (7 days default), so a
--   heavy batch user cannot fill the 500 MB free-tier database.

alter table public.nodes add column if not exists trusted boolean not null default false;
grant select (trusted) on public.nodes to authenticated;

create table if not exists public.batch_files (
  id         text primary key,
  user_id    uuid not null references public.profiles (id) on delete cascade,
  purpose    text not null check (purpose in ('batch', 'batch_output')),
  filename   text not null,
  bytes      integer not null,
  content    text not null,
  created_at timestamptz not null default now()
);
create index if not exists batch_files_created on public.batch_files (created_at);

create table if not exists public.batches (
  id                text primary key,
  user_id           uuid not null references public.profiles (id) on delete cascade,
  api_key_id        text references public.api_keys (id) on delete set null,
  input_file_id     text not null,
  output_file_id    text,
  error_file_id     text,
  endpoint          text not null,
  completion_window text not null,
  status            text not null check (status in ('validating', 'in_progress', 'finalizing', 'completed', 'failed', 'expired', 'cancelling', 'cancelled')),
  total             integer not null,
  completed         integer not null default 0,
  failed            integer not null default 0,
  cursor            integer not null default 0,
  metadata          jsonb,
  errors            jsonb,
  created_at        timestamptz not null default now(),
  expires_at        timestamptz not null,
  in_progress_at    timestamptz,
  finalizing_at     timestamptz,
  completed_at      timestamptz,
  failed_at         timestamptz,
  expired_at        timestamptz,
  cancelling_at     timestamptz,
  cancelled_at      timestamptz
);
create index if not exists batches_user on public.batches (user_id, created_at desc);
create index if not exists batches_status on public.batches (status, created_at);

alter table public.batch_files enable row level security;
alter table public.batches enable row level security;
revoke all on public.batch_files, public.batches from anon, authenticated;
