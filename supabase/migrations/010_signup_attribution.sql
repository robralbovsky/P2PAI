-- p2pAI — "How did you hear about VRAMGrid?" answers from the signup form (AI search visibility tracking).
-- Paste into Supabase Dashboard → SQL Editor → Run, after 009_referral_attribution.sql. Safe to run more than once.
--
-- • The web's signUp action puts the optional answers in the user's metadata ({"attribution": {...}}, parsed by
--   web/lib/attribution.ts). The trigger below copies them here when the auth.users row is inserted, so they are
--   saved whether or not "Confirm email" is on, with no extra request.
-- • Operator-only: no privileges for anon/authenticated (read it in the SQL editor). Users can't read, write or
--   change it, and it is never written after signup.
-- • Never blocks a signup: values that fail a check are dropped (bad source → no row; bad assistant/prompt → null),
--   and any other error is logged as a warning and ignored.
-- • The trigger is named after on_auth_user_created (001) so it fires after it (Postgres fires same-event triggers
--   in name order): the profile this row references exists by then.

create table if not exists public.signup_attribution (
  user_id      uuid primary key references public.profiles (id) on delete cascade,
  source       text not null check (source in ('ai_assistant', 'search', 'social', 'community', 'youtube', 'github', 'friend', 'other')),
  ai_assistant text check (ai_assistant in ('chatgpt', 'claude', 'perplexity', 'gemini', 'copilot', 'other')),
  ai_prompt    text check (char_length(ai_prompt) between 1 and 500),
  created_at   timestamptz not null default now()
);

alter table public.signup_attribution enable row level security;
revoke all on public.signup_attribution from anon, authenticated;

-- "Which AI prompts bring developers in": only AI-assistant rows are indexed.
create index if not exists signup_attribution_ai on public.signup_attribution (ai_assistant, created_at) where source = 'ai_assistant';

create or replace function public.capture_signup_attribution()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  a jsonb := new.raw_user_meta_data -> 'attribution';
  src text;
  ai text;
  prompt text;
begin
  if a is null or jsonb_typeof(a) <> 'object' then
    return new;
  end if;
  src := a ->> 'source';
  if src is null or src not in ('ai_assistant', 'search', 'social', 'community', 'youtube', 'github', 'friend', 'other') then
    return new;
  end if;
  if src = 'ai_assistant' then
    ai := a ->> 'ai_assistant';
    if ai not in ('chatgpt', 'claude', 'perplexity', 'gemini', 'copilot', 'other') then
      ai := null;
    end if;
    prompt := nullif(btrim(left(a ->> 'ai_prompt', 500)), '');
  end if;
  insert into public.signup_attribution (user_id, source, ai_assistant, ai_prompt)
  values (new.id, src, ai, prompt)
  on conflict (user_id) do nothing;
  return new;
exception when others then
  raise warning 'signup attribution not saved for %: %', new.id, sqlerrm;
  return new;
end $$;

revoke all on function public.capture_signup_attribution() from public, anon, authenticated;

drop trigger if exists on_auth_user_created_signup_attribution on auth.users;
create trigger on_auth_user_created_signup_attribution
  after insert on auth.users for each row execute function public.capture_signup_attribution();
