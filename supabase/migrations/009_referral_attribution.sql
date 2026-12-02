-- p2pAI — Phase 3: lightweight referral attribution (?ref=<code> links).
-- Paste into Supabase Dashboard → SQL Editor → Run, after 008_api_hardening.sql. Safe to run more than once.
--
-- • profiles.referred_by: the referral code an account arrived with. The web keeps ?ref= from any page in the
--   vramgrid_ref cookie and attaches it once the visitor is signed in (web/proxy.ts, web/lib/referral.ts). A user's
--   own code is their id without hyphens. Codes are not checked against profiles: an unknown code just attributes
--   to nobody. Nothing is paid from this yet; the post-beta creator/host revenue share will be computed from it.
-- • Set once. The owner may write it while it is null (column grant + the own-row update policy from 001); after
--   that a trigger refuses any change, for every role, so a later ?ref= link can't re-attribute an account.
-- • referred_at is stamped by that trigger when the code is attached, and users can't write it, so settlement can
--   tell a signup-time referral from one attached to an account that already existed.
-- • A user can't refer themselves.

alter table public.profiles add column if not exists referred_by text;
alter table public.profiles add column if not exists referred_at timestamptz;

alter table public.profiles drop constraint if exists profiles_referred_by_format;
alter table public.profiles add constraint profiles_referred_by_format
  check (referred_by is null or referred_by ~ '^[A-Za-z0-9_-]{1,32}$');

alter table public.profiles drop constraint if exists profiles_referred_by_not_self;
alter table public.profiles add constraint profiles_referred_by_not_self
  check (referred_by is null or lower(referred_by) <> replace(id::text, '-', ''));

-- "Who did this code bring in": only referred accounts are indexed.
create index if not exists profiles_referred_by on public.profiles (referred_by) where referred_by is not null;

create or replace function public.profiles_referral_set_once() returns trigger
language plpgsql set search_path = '' as $$
begin
  if old.referred_by is not null and new.referred_by is distinct from old.referred_by then
    raise exception 'profile % already has a referrer', old.id using errcode = 'check_violation';
  end if;
  if old.referred_by is null and new.referred_by is not null then
    new.referred_at := now();
  end if;
  return new;
end $$;

drop trigger if exists profiles_referral_set_once on public.profiles;
create trigger profiles_referral_set_once
  before update of referred_by on public.profiles
  for each row execute function public.profiles_referral_set_once();

grant update (referred_by) on public.profiles to authenticated;
