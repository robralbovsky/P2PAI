-- p2pAI — Phase 3: the orchestrator spends buyer credit, and free starter credit is never paid out to hosts.
-- Paste into Supabase Dashboard → SQL Editor → Run, after 003_starter_credits.sql. Safe to run more than once.
--
-- • credit_balances.promo_microcents: the part of balance_microcents that is free starter credit.
--   The orchestrator debits balance_microcents per request (starter credit first) and pays a host only for
--   the share the buyer paid for with money. Without this, one person could sign up many accounts and route
--   each $1.00 starter credit to a host machine they own, then withdraw 80% of it.
-- • Backfill (first run only): no credit had ever been spent before this file, so a balance is starter credit
--   plus Stripe purchases. Whatever is not covered by stripe_payments is starter credit.
-- • Replaces handle_new_user() again (from 003) so new signups get their $1.00 tagged as starter credit. If you
--   ever re-run 003 on its own, re-run this file afterwards, or new starter credit becomes payable to hosts.
-- • The orchestrator debits as the database owner (DATABASE_URL), not through RLS. Users still only read
--   their own row (002's policy and table grant also cover the new column); nobody can write it.

do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'credit_balances' and column_name = 'promo_microcents'
  ) then
    alter table public.credit_balances add column promo_microcents bigint not null default 0;
    update public.credit_balances b
       set promo_microcents = greatest(0, least(
             b.balance_microcents,
             b.balance_microcents - coalesce(
               (select sum(p.amount_cents)::bigint * 1000000 from public.stripe_payments p where p.user_id = b.user_id), 0)));
  end if;
end $$;

alter table public.credit_balances drop constraint if exists credit_balances_promo_nonnegative;
alter table public.credit_balances add constraint credit_balances_promo_nonnegative check (promo_microcents >= 0);

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, email) values (new.id, new.email) on conflict (id) do nothing;
  insert into public.credit_balances (user_id, balance_microcents, promo_microcents)
  values (new.id, 100000000, 100000000)
  on conflict (user_id) do nothing;
  return new;
end $$;
