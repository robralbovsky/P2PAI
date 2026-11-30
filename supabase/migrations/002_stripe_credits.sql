-- p2pAI — Phase 3: prepaid buyer credits bought with Stripe Checkout.
-- Paste into Supabase Dashboard → SQL Editor → Run, after 001_init.sql. Safe to run more than once.
--
-- • credit_balances: one row per buyer, integer micro-cents like every other amount
--   (1 USD = 100 cents = 100,000,000 µ¢, so 1 cent = 1,000,000 µ¢).
-- • stripe_payments: one row per paid Checkout Session. Its primary key is what makes crediting
--   idempotent: Stripe retries webhooks and may deliver the same event more than once.
-- • credit_user_from_stripe(): the only way a balance goes up. security definer, executable by the
--   service role only (the web app's Stripe webhook), never by anon/authenticated users.

-- ─── credit_balances ─────────────────────────────────────────────────────────
create table if not exists public.credit_balances (
  user_id            uuid primary key references public.profiles (id) on delete cascade,
  balance_microcents bigint not null default 0,
  updated_at         timestamptz not null default now()
);

-- ─── stripe_payments ─────────────────────────────────────────────────────────
create table if not exists public.stripe_payments (
  stripe_session_id text primary key,                -- cs_live_… / cs_test_…
  user_id           uuid references public.profiles (id) on delete set null,
  amount_cents      integer not null check (amount_cents > 0),
  created_at        timestamptz not null default now()
);
create index if not exists stripe_payments_user on public.stripe_payments (user_id, created_at desc);

-- ─── RLS: buyers read their own balance and purchases; nobody writes directly ─
alter table public.credit_balances enable row level security;
alter table public.stripe_payments enable row level security;
revoke all on public.credit_balances, public.stripe_payments from anon, authenticated;

drop policy if exists credit_balances_own_select on public.credit_balances;
create policy credit_balances_own_select on public.credit_balances for select to authenticated
  using (user_id = (select auth.uid()));
grant select on public.credit_balances to authenticated;

drop policy if exists stripe_payments_own_select on public.stripe_payments;
create policy stripe_payments_own_select on public.stripe_payments for select to authenticated
  using (user_id = (select auth.uid()));
grant select on public.stripe_payments to authenticated;

-- ─── credit_user_from_stripe ─────────────────────────────────────────────────
-- Returns true if the session was credited now, false if it had already been processed.
-- Runs in one transaction: the payment row and the balance change commit together or not at all.
-- A concurrent duplicate blocks on the primary key until the first commits, then sees the conflict.
create or replace function public.credit_user_from_stripe(p_session_id text, p_user_id uuid, p_amount_cents integer)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  inserted integer;
begin
  if p_session_id is null or p_session_id = '' then
    raise exception 'credit_user_from_stripe: session id is required';
  end if;
  if p_user_id is null then
    raise exception 'credit_user_from_stripe: user id is required';
  end if;
  if p_amount_cents is null or p_amount_cents <= 0 or p_amount_cents > 100000 then
    raise exception 'credit_user_from_stripe: amount_cents out of range: %', p_amount_cents;
  end if;

  insert into public.stripe_payments (stripe_session_id, user_id, amount_cents)
  values (p_session_id, p_user_id, p_amount_cents)
  on conflict (stripe_session_id) do nothing;
  get diagnostics inserted = row_count;
  if inserted = 0 then
    return false;
  end if;

  insert into public.credit_balances as b (user_id, balance_microcents, updated_at)
  values (p_user_id, p_amount_cents::bigint * 1000000, now())
  on conflict (user_id) do update
    set balance_microcents = b.balance_microcents + excluded.balance_microcents,
        updated_at = now();
  return true;
end $$;

-- Supabase grants execute on new public functions to anon/authenticated by default. Revoke it,
-- otherwise any signed-in user could call this over the REST API and mint credits.
revoke all on function public.credit_user_from_stripe(text, uuid, integer) from public, anon, authenticated;
grant execute on function public.credit_user_from_stripe(text, uuid, integer) to service_role;
