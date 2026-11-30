-- p2pAI — Phase 3: $1.00 of free starter credits for every new account.
-- Paste into Supabase Dashboard → SQL Editor → Run, after 002_stripe_credits.sql. Safe to run more than once.
--
-- Replaces handle_new_user() from 001_init.sql (the on_auth_user_created trigger already calls it, so the
-- trigger itself is unchanged). If you ever re-run 001 on its own, re-run this file afterwards, or new
-- signups go back to a $0 balance.
--
-- • $1.00 = 100 cents = 100,000,000 µ¢ (STARTER_CREDIT_MICROCENTS in shared/src/pricing.ts; a test keeps
--   the two equal).
-- • The profile and the balance are written in the same statement as the auth.users insert, so either the
--   user exists with $1.00 or the signup rolls back. The dashboard's first render already sees the balance.
-- • on conflict do nothing: a user is only ever granted once, and the trigger never fails a signup over an
--   existing row. Existing users are not backfilled.
-- • There is no credit ledger table yet (balances go up only via credit_user_from_stripe() and this
--   trigger), so the grant is not logged separately.

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, email) values (new.id, new.email) on conflict (id) do nothing;
  insert into public.credit_balances (user_id, balance_microcents)
  values (new.id, 100000000)
  on conflict (user_id) do nothing;
  return new;
end $$;
