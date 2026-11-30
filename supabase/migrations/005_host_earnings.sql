-- p2pAI — Phase 3: hosts can turn their earnings into API credit, with a 25% bonus.
-- Paste into Supabase Dashboard → SQL Editor → Run, after 004_credit_spending.sql. Safe to run more than once.
--
-- Why: every cash payout costs Stripe Connect fees, and a hobbyist host earning a few dollars a month can cost
-- more to pay than they earn the network. Credit costs nothing to issue, keeps the money in the network, and
-- turns hosts into buyers.
--
-- • Earnings = sum(usage_ledger.payout_microcents) where the user was the host. Those payouts are already
--   limited to work paid for with bought credit (004), so the converted principal is real money and is added
--   as bought credit. The 25% bonus (HOST_CREDIT_BONUS in shared/src/pricing.ts; a test keeps them equal) is
--   added as starter credit (promo_microcents): it can be spent but never paid out again, so converting and
--   re-spending through another account can't create cash.
-- • host_credit_conversions: one row per conversion. A future cash payout must subtract these, like this file's
--   host_earnings() does.
-- • Both functions are security definer (usage_ledger.host_user_id is not granted to app users) and act only on
--   auth.uid(). The credit_balances row is locked first, so two conversions of one user run one after the other.

create table if not exists public.host_credit_conversions (
  id                  bigint generated always as identity primary key,
  user_id             uuid not null references public.profiles (id) on delete cascade,
  earnings_microcents bigint not null check (earnings_microcents > 0),
  credit_microcents   bigint not null check (credit_microcents >= earnings_microcents),
  created_at          timestamptz not null default now()
);
create index if not exists host_credit_conversions_user on public.host_credit_conversions (user_id, created_at desc);

alter table public.host_credit_conversions enable row level security;
revoke all on public.host_credit_conversions from anon, authenticated;
drop policy if exists host_credit_conversions_own_select on public.host_credit_conversions;
create policy host_credit_conversions_own_select on public.host_credit_conversions for select to authenticated
  using (user_id = (select auth.uid()));
grant select on public.host_credit_conversions to authenticated;

-- ─── host_earnings(): what the signed-in host has earned, converted, and can still convert ───
create or replace function public.host_earnings()
returns table (earned_microcents bigint, converted_microcents bigint, available_microcents bigint)
language plpgsql stable security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  earned bigint;
  converted bigint;
begin
  if uid is null then
    raise exception 'host_earnings: not signed in';
  end if;
  select coalesce(sum(l.payout_microcents), 0)::bigint into earned from public.usage_ledger l where l.host_user_id = uid;
  select coalesce(sum(c.earnings_microcents), 0)::bigint into converted from public.host_credit_conversions c where c.user_id = uid;
  return query select earned, converted, greatest(earned - converted, 0);
end $$;

-- ─── convert_host_earnings(): convert everything available; returns what was converted and granted ───
create or replace function public.convert_host_earnings()
returns table (earnings_microcents bigint, credit_microcents bigint)
language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := (select auth.uid());
  avail bigint;
  bonus bigint;
begin
  if uid is null then
    raise exception 'convert_host_earnings: not signed in';
  end if;
  insert into public.credit_balances (user_id) values (uid) on conflict (user_id) do nothing;
  perform 1 from public.credit_balances where user_id = uid for update; -- serialize this user's conversions

  select e.available_microcents into avail from public.host_earnings() e;
  if avail <= 0 then
    return query select 0::bigint, 0::bigint;
    return;
  end if;
  bonus := avail / 4; -- 25%, rounded down

  insert into public.host_credit_conversions (user_id, earnings_microcents, credit_microcents)
  values (uid, avail, avail + bonus);
  update public.credit_balances
     set balance_microcents = balance_microcents + avail + bonus,
         promo_microcents   = promo_microcents + bonus,
         updated_at         = now()
   where user_id = uid;
  return query select avail, avail + bonus;
end $$;

revoke all on function public.host_earnings() from public, anon;
revoke all on function public.convert_host_earnings() from public, anon;
grant execute on function public.host_earnings() to authenticated;
grant execute on function public.convert_host_earnings() to authenticated;
