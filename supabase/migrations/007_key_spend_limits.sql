-- p2pAI — Phase 3: optional spend limit per API key.
-- Paste into Supabase Dashboard → SQL Editor → Run, after 006_trusted_hosts_and_batches.sql. Safe to run more than once.
--
-- • spend_limit_microcents: set by the buyer on the API dashboard (null = no limit beyond the account balance).
--   Lets a buyer hand a key to a script, a teammate or a client app without risking the whole balance, and caps the
--   damage of a leaked key.
-- • spent_microcents: lifetime spend through the key, added by the orchestrator in the same statement that debits
--   the balance. Buyers can read it but never write it.

alter table public.api_keys add column if not exists spend_limit_microcents bigint;
alter table public.api_keys add column if not exists spent_microcents bigint not null default 0;

alter table public.api_keys drop constraint if exists api_keys_spend_limit_nonnegative;
alter table public.api_keys add constraint api_keys_spend_limit_nonnegative
  check (spend_limit_microcents is null or spend_limit_microcents >= 0);

grant select (spend_limit_microcents, spent_microcents) on public.api_keys to authenticated;
grant insert (spend_limit_microcents) on public.api_keys to authenticated;
grant update (spend_limit_microcents) on public.api_keys to authenticated;
