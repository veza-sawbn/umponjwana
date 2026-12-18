-- ============================================================================
-- Visit Drakensberg — custom questions on waiver forms, and traveller details
--
-- Operators can now add their own questions to a waiver form (short or long
-- answer, choose one / several, yes-no, number, date, phone, email), choose
-- where on the participant's form each one appears, and link a question to a
-- traveller-profile detail such as dietary requirements, so the answer is
-- also kept on the customer's record.
--
-- The questions live in vd_waiver_templates.fields->'custom' (an array of
-- {id, label, type, required, help, options, placement, profileKey}), so
-- vd_waiver_open, vd_waiver_submit and vd_waiver_link_submit carry them into
-- the participant's form and the submission's template_snapshot unchanged.
-- An answer is stored in vd_waiver_submissions.answers under 'cf_' || id.
-- See lib/waiver-custom-fields.ts.
--
-- This migration adds:
--
--   1. vd_traveller_details — one row per (email, detail), the customer's
--      latest answer for each profile detail. Keyed on email rather than
--      account, because most participants sign without an account; user_id
--      is filled in when an account with that email exists.
--   2. A BEFORE INSERT trigger on vd_waiver_submissions that refuses a
--      signature missing a required custom answer, or with an over-long
--      one. A trigger rather than a change to the submit functions, so both
--      the personal-link and the group-link paths are covered by one check.
--   3. An AFTER INSERT trigger that copies answers of profile-linked
--      questions into vd_traveller_details. It never blocks a signature: a
--      failure is logged as a warning and the waiver is still recorded.
--
-- Access: the customer reads (and may delete) their own details; staff
-- (is_ops) read all. Nobody writes directly — only the trigger.
-- ============================================================================
-- @rollback: additive — drop the two triggers and vd_traveller_details.

-- ── 1. Traveller details ────────────────────────────────────────────────────
create table if not exists vd_traveller_details (
  id             uuid primary key default gen_random_uuid(),
  email          text not null check (email = lower(email)),
  user_id        uuid references auth.users(id) on delete set null,
  detail_key     text not null check (detail_key in (
                   'dietary_requirements', 'food_allergies', 'accessibility_needs',
                   'emergency_contact', 'phone', 'nationality', 'clothing_size')),
  value          text not null check (length(value) <= 2000),
  -- Where the latest value came from.
  source         text not null default 'waiver',
  supplier_id    uuid references auth.users(id) on delete set null,
  submission_id  uuid references vd_waiver_submissions(id) on delete set null,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  unique (email, detail_key)
);
create index if not exists vd_traveller_details_user_idx on vd_traveller_details (user_id);

alter table vd_traveller_details enable row level security;

drop policy if exists "Travellers read own details"   on vd_traveller_details;
drop policy if exists "Travellers delete own details" on vd_traveller_details;
drop policy if exists "Staff read traveller details"  on vd_traveller_details;

create policy "Travellers read own details" on vd_traveller_details for select using (
  user_id = auth.uid()
  or email = (select lower(p.email) from profiles p where p.id = auth.uid())
);
create policy "Travellers delete own details" on vd_traveller_details for delete using (
  user_id = auth.uid()
  or email = (select lower(p.email) from profiles p where p.id = auth.uid())
);
create policy "Staff read traveller details" on vd_traveller_details
  for select using (coalesce(is_ops(), false));
-- No insert/update policy: rows are written only by the trigger below.

-- ── 2. Check required custom answers ────────────────────────────────────────
create or replace function public.vd_waiver_check_custom_fields()
returns trigger language plpgsql set search_path = public as $$
declare
  v_custom jsonb := new.template_snapshot->'fields'->'custom';
  f        jsonb;
  v        text;
begin
  if v_custom is null or jsonb_typeof(v_custom) <> 'array' then
    return new;
  end if;
  for f in select * from jsonb_array_elements(v_custom) loop
    v := btrim(coalesce(new.answers->>('cf_' || (f->>'id')), ''));
    if v = '' and coalesce((f->>'required')::boolean, false) then
      raise exception 'Please answer “%”.', coalesce(f->>'label', 'every required question');
    end if;
    if length(v) > 2000 then
      raise exception 'Your answer to “%” is too long.', coalesce(f->>'label', 'a question');
    end if;
  end loop;
  return new;
end;
$$;

drop trigger if exists vd_waiver_check_custom_fields on vd_waiver_submissions;
create trigger vd_waiver_check_custom_fields
  before insert on vd_waiver_submissions
  for each row execute function vd_waiver_check_custom_fields();

-- ── 3. Copy profile-linked answers to the traveller's details ───────────────
create or replace function public.vd_waiver_sync_traveller_details()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_custom jsonb := new.template_snapshot->'fields'->'custom';
  v_email  text;
  v_user   uuid;
  f        jsonb;
  v_key    text;
  v        text;
begin
  if v_custom is null or jsonb_typeof(v_custom) <> 'array' then
    return new;
  end if;

  begin
    select lower(btrim(coalesce(participant_email, ''))) into v_email
      from vd_waiver_requests where id = new.request_id;
    -- A group-link signer may leave email blank: nothing to file it under.
    if coalesce(v_email, '') !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
      return new;
    end if;

    select id into v_user from profiles
     where lower(email) = v_email
     order by created_at limit 1;

    for f in select * from jsonb_array_elements(v_custom) loop
      v_key := f->>'profileKey';
      if v_key is null or v_key not in (
        'dietary_requirements', 'food_allergies', 'accessibility_needs',
        'emergency_contact', 'phone', 'nationality', 'clothing_size') then
        continue;
      end if;
      v := btrim(coalesce(new.answers->>('cf_' || (f->>'id')), ''));
      if v = '' then
        continue;
      end if;

      insert into vd_traveller_details
        (email, user_id, detail_key, value, source, supplier_id, submission_id)
      values
        (v_email, v_user, v_key, left(v, 2000), 'waiver', new.supplier_id, new.id)
      on conflict (email, detail_key) do update
        set value         = excluded.value,
            user_id       = coalesce(excluded.user_id, vd_traveller_details.user_id),
            source        = excluded.source,
            supplier_id   = excluded.supplier_id,
            submission_id = excluded.submission_id,
            updated_at    = now();
    end loop;
  exception when others then
    -- The signature matters more than the copy: never lose a waiver over it.
    raise warning 'vd_waiver_sync_traveller_details: %', sqlerrm;
  end;
  return new;
end;
$$;
revoke all on function public.vd_waiver_sync_traveller_details() from public, anon, authenticated;

drop trigger if exists vd_waiver_sync_traveller_details on vd_waiver_submissions;
create trigger vd_waiver_sync_traveller_details
  after insert on vd_waiver_submissions
  for each row execute function vd_waiver_sync_traveller_details();
