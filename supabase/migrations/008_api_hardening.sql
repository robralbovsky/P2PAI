-- p2pAI — Phase 3: API hardening before external traffic.
-- Paste into Supabase Dashboard → SQL Editor → Run, after 007_key_spend_limits.sql. Safe to run more than once.
--
-- • Revoked API keys stay revoked. The owner could set revoked_at back to null through the Data API (the column is
--   updatable so the dashboard can revoke), which would bring a leaked key back to life. A trigger refuses that for
--   every role; create a new key instead.
-- • batch_files (user_id) index: the orchestrator sums each account's stored batch bytes (the 25 MB cap,
--   P2P_BATCH_MAX_STORAGE_BYTES) on every upload and every batch line.
-- • buyer_usage_30d: the API dashboard's 30-day totals, summed in SQL. The Data API returns at most 1000 rows, so
--   summing request rows in the browser stopped counting there. security_invoker: the caller's RLS on requests
--   applies, so each buyer sees one row, their own.

create or replace function public.api_keys_keep_revoked() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.revoked_at is not null and new.revoked_at is distinct from old.revoked_at then
    raise exception 'API key % is revoked and cannot be restored; create a new key', old.id
      using errcode = 'check_violation';
  end if;
  return new;
end $$;

drop trigger if exists api_keys_keep_revoked on public.api_keys;
create trigger api_keys_keep_revoked
  before update of revoked_at on public.api_keys
  for each row execute function public.api_keys_keep_revoked();

create index if not exists batch_files_user on public.batch_files (user_id);

create or replace view public.buyer_usage_30d with (security_invoker = on) as
select
  r.user_id,
  count(*)                                                as requests,
  coalesce(sum(r.prompt_tokens + r.completion_tokens), 0) as tokens,
  coalesce(sum(r.cost_microcents), 0)                     as cost_microcents
from public.requests r
where r.created_at >= now() - interval '30 days'
group by r.user_id;
revoke all on public.buyer_usage_30d from anon, authenticated;
grant select on public.buyer_usage_30d to authenticated;
