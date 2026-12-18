-- ============================================================================
-- Custom waiver questions and traveller details
--
-- See supabase/migrations/20261219_waiver_custom_fields.sql. Checks that a
-- required custom answer is enforced on both signing paths, that answers of
-- profile-linked questions reach vd_traveller_details (and only those), and
-- that the details are readable by their owner and staff only.
-- ============================================================================

\set ON_ERROR_STOP on

do $$
declare
  v_sup      uuid;
  v_other    uuid;
  v_guest    uuid;
  v_stranger uuid;
  v_template uuid;
begin
  raise notice 'waiver custom fields';

  v_sup      := vdtest.make_user('cf-supplier@example.test', 'supplier', null, true);
  v_other    := vdtest.make_user('cf-other@example.test',    'supplier', null, true);
  v_guest    := vdtest.make_user('Dee@Example.test',         'visitor');
  v_stranger := vdtest.make_user('cf-stranger@example.test', 'visitor');

  perform vdtest.act_as_nobody();
  insert into vd_waiver_templates (supplier_id, title, clauses, fields)
  values (v_sup, 'Overnight hike',
    '[{"id":"c1","text":"I accept the risks","required":true}]'::jsonb,
    '{"phone":true,"custom":[
        {"id":"diet","label":"Dietary requirements","type":"multi_select","required":true,
         "options":["Vegetarian","Halaal"],"placement":"details","profileKey":"dietary_requirements"},
        {"id":"size","label":"Jacket size","type":"select","required":false,
         "options":["S","M","L"],"placement":"after_clauses","profileKey":null},
        {"id":"bad","label":"Smuggled","type":"text","required":false,
         "placement":"details","profileKey":"password"}
      ]}'::jsonb)
  returning id into v_template;

  insert into vd_waiver_requests (token, template_id, supplier_id, participant_name, participant_email, activity_name)
  values ('cf-personal', v_template, v_sup, 'Dee Hiker', 'dee@example.test', 'Amphitheatre'),
         ('cf-nomail',   v_template, v_sup, 'No Mail',  '',                 'Amphitheatre');
  insert into vd_waiver_links (token, template_id, supplier_id, activity_name)
  values ('cf-link', v_template, v_sup, 'Amphitheatre');

  perform set_config('test.guest', v_guest::text, false);
  perform set_config('test.stranger', v_stranger::text, false);
  perform set_config('test.other', v_other::text, false);
end $$;

set local role anon;

do $$
begin
  perform vdtest.act_as_nobody();

  perform vdtest.eq(vd_waiver_open('cf-personal')->'template'->'fields'->'custom'->0->>'label',
    'Dietary requirements', 'custom questions reach the participant''s form');

  perform vdtest.raises(
    $q$select vd_waiver_submit('cf-personal', '{}', '{"c1":true}', 'Dee Hiker')$q$,
    'Dietary requirements', 'a missing required custom answer is refused');
  perform vdtest.raises(
    $q$select vd_waiver_submit('cf-personal', '{"cf_diet":"   "}', '{"c1":true}', 'Dee Hiker')$q$,
    'Dietary requirements', 'a blank required custom answer is refused');
  perform vdtest.raises(
    $q$select vd_waiver_link_submit('cf-link', '', '{}', '{"c1":true}', 'Lee Hiker')$q$,
    'Dietary requirements', 'the group-link path enforces it too');
  perform vdtest.raises(
    format('select vd_waiver_submit(%L, %L::jsonb, %L, %L)', 'cf-personal',
      jsonb_build_object('cf_diet', repeat('x', 2001)), '{"c1":true}', 'Dee Hiker'),
    'too long', 'an over-long answer is refused');

  perform vdtest.allows(
    $q$select vd_waiver_submit('cf-personal',
         '{"cf_diet":"Vegetarian\nHalaal","cf_size":"M","cf_bad":"secret","phone":"082 000 0000"}',
         '{"c1":true}', 'Dee Hiker')$q$,
    'a complete waiver signs');
  perform vdtest.allows(
    $q$select vd_waiver_submit('cf-nomail', '{"cf_diet":"Halaal"}', '{"c1":true}', 'No Mail')$q$,
    'a participant without an email still signs');
  perform vdtest.allows(
    $q$select vd_waiver_link_submit('cf-link', 'dee@example.test', '{"cf_diet":"Halaal"}', '{"c1":true}', 'Dee Hiker')$q$,
    'the same person signs again through a group link');
end $$;

reset role;

do $$
declare
  v_guest uuid := current_setting('test.guest')::uuid;
begin
  perform vdtest.eq(
    (select count(*)::int from vd_traveller_details where email = 'dee@example.test'), 1,
    'only the profile-linked question was copied, once per detail');
  perform vdtest.eq(
    (select value from vd_traveller_details where email = 'dee@example.test' and detail_key = 'dietary_requirements'),
    'Halaal', 'the latest answer wins');
  perform vdtest.eq(
    (select user_id from vd_traveller_details where email = 'dee@example.test'), v_guest,
    'the detail is linked to the account with that email');
  perform vdtest.eq(
    (select count(*)::int from vd_traveller_details where detail_key not in ('dietary_requirements')), 0,
    'an unknown profile key and an unlinked question are never copied');
end $$;

-- ── Who can read the details ────────────────────────────────────────────────
set local role authenticated;

do $$
declare
  v_seen int;
begin
  perform vdtest.act_as(current_setting('test.guest')::uuid);
  select count(*) into v_seen from vd_traveller_details;
  perform vdtest.eq(v_seen, 1, 'the traveller reads their own details');

  perform vdtest.act_as(current_setting('test.stranger')::uuid);
  select count(*) into v_seen from vd_traveller_details;
  perform vdtest.eq(v_seen, 0, 'another visitor reads nothing');

  perform vdtest.act_as(current_setting('test.other')::uuid);
  select count(*) into v_seen from vd_traveller_details;
  perform vdtest.eq(v_seen, 0, 'an unrelated supplier reads nothing');

  begin
    insert into vd_traveller_details (email, detail_key, value) values ('x@example.test', 'phone', '1');
    v_seen := 1;
  exception when insufficient_privilege or check_violation then
    v_seen := 0;
  end;
  perform vdtest.eq(v_seen, 0, 'nobody writes details directly');

  perform vdtest.act_as(current_setting('test.guest')::uuid);
  delete from vd_traveller_details;
  perform vdtest.act_as_nobody();
end $$;

reset role;

do $$
begin
  perform vdtest.eq((select count(*)::int from vd_traveller_details), 0,
    'the traveller can delete their own details');
end $$;
