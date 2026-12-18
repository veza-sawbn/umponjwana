/**
 * Operator-defined questions on a waiver form ("custom fields").
 *
 * Kept free of Supabase imports so the participant page, the builder, the
 * record views and the unit tests can all share one definition of what a
 * custom field is and how its answer is checked.
 *
 * Storage: a template's custom fields live in `fields.custom` on
 * vd_waiver_templates, so they are carried through vd_waiver_open and into
 * every submission's template_snapshot without any change to those
 * functions. An answer is stored in the submission's `answers` under
 * `customAnswerKey(field.id)`, next to the built-in fields' answers.
 *
 * Field ids are generated once and never reused, for the same reason clause
 * ids are: past submissions are read back against them.
 *
 * Server-side, vd_waiver_check_custom_fields (20261219_waiver_custom_fields.sql)
 * re-checks required fields and answer length, and
 * vd_waiver_sync_traveller_details copies answers of fields linked to a
 * profile detail into vd_traveller_details. Keep PROFILE_DETAILS in step
 * with the check constraint there.
 */

import type { BuiltinWaiverField, WaiverFields } from './waivers'

export type WaiverCustomFieldType =
  | 'text'
  | 'textarea'
  | 'number'
  | 'date'
  | 'email'
  | 'phone'
  | 'yes_no'
  | 'select'
  | 'multi_select'

/** Where on the participant's form the question is shown. */
export type WaiverCustomFieldPlacement = 'details' | 'before_clauses' | 'after_clauses'

export type WaiverCustomField = {
  id: string
  label: string
  type: WaiverCustomFieldType
  required: boolean
  /** Shown under the input on the participant's form. */
  help?: string
  /** Choices for select / multi_select. */
  options?: string[]
  placement: WaiverCustomFieldPlacement
  /** When set, the answer is also saved to the participant's traveller profile. */
  profileKey?: ProfileDetailKey | null
}

export const CUSTOM_FIELD_TYPES: { value: WaiverCustomFieldType; label: string }[] = [
  { value: 'text',         label: 'Short answer' },
  { value: 'textarea',     label: 'Long answer' },
  { value: 'select',       label: 'Choose one' },
  { value: 'multi_select', label: 'Choose several' },
  { value: 'yes_no',       label: 'Yes / No' },
  { value: 'number',       label: 'Number' },
  { value: 'date',         label: 'Date' },
  { value: 'phone',        label: 'Phone number' },
  { value: 'email',        label: 'Email' },
]

export const CUSTOM_FIELD_PLACEMENTS: { value: WaiverCustomFieldPlacement; label: string; hint: string }[] = [
  { value: 'details',        label: 'Your details',            hint: 'With name, phone and the other participant details.' },
  { value: 'before_clauses', label: 'Before the statements',   hint: 'Its own section, before the statements to accept.' },
  { value: 'after_clauses',  label: 'After the statements',    hint: 'Its own section, just before the signature.' },
]

/** Section headings on the participant's form for the two standalone placements. */
export const PLACEMENT_SECTION_TITLE: Record<Exclude<WaiverCustomFieldPlacement, 'details'>, string> = {
  before_clauses: 'A few questions',
  after_clauses: 'Before you sign',
}

/**
 * The traveller-profile details a waiver answer can be saved to. A fixed
 * list rather than free text, so every operator files "dietary needs" under
 * the same key and the profile reads as one record per customer.
 */
export const PROFILE_DETAILS = [
  { key: 'dietary_requirements',  label: 'Dietary requirements',      suggestedType: 'multi_select' as WaiverCustomFieldType,
    suggestedOptions: ['None', 'Vegetarian', 'Vegan', 'Halaal', 'Kosher', 'Gluten-free', 'Dairy-free', 'Other'] },
  { key: 'food_allergies',        label: 'Food allergies',            suggestedType: 'textarea' as WaiverCustomFieldType },
  { key: 'accessibility_needs',   label: 'Accessibility or mobility needs', suggestedType: 'textarea' as WaiverCustomFieldType },
  { key: 'emergency_contact',     label: 'Emergency contact',         suggestedType: 'text' as WaiverCustomFieldType },
  { key: 'phone',                 label: 'Phone number',              suggestedType: 'phone' as WaiverCustomFieldType },
  { key: 'nationality',           label: 'Nationality',               suggestedType: 'text' as WaiverCustomFieldType },
  { key: 'clothing_size',         label: 'Clothing / gear size',      suggestedType: 'select' as WaiverCustomFieldType,
    suggestedOptions: ['XS', 'S', 'M', 'L', 'XL', 'XXL'] },
] as const

export type ProfileDetailKey = (typeof PROFILE_DETAILS)[number]['key']

export const MAX_CUSTOM_FIELDS = 30
export const MAX_ANSWER_LENGTH = 2000
export const MAX_OPTIONS = 30

export function profileDetailLabel(key: string | null | undefined): string | null {
  if (!key) return null
  return PROFILE_DETAILS.find(d => d.key === key)?.label ?? null
}

/** The key an answer is stored under in a submission's `answers`. */
export function customAnswerKey(fieldId: string): string {
  return `cf_${fieldId}`
}

export function isChoiceType(t: WaiverCustomFieldType): boolean {
  return t === 'select' || t === 'multi_select'
}

/** Multi-select answers are stored as one string, one choice per line, so
 *  `answers` stays a flat string map and a choice may contain a comma. */
export function joinChoices(choices: string[]): string {
  return choices.join('\n')
}
export function splitChoices(value: string | undefined | null): string[] {
  return (value ?? '').split('\n').map(s => s.trim()).filter(Boolean)
}

/** How an answer reads in a record: choices joined with commas. */
export function displayAnswer(field: Pick<WaiverCustomField, 'type'> | undefined, value: string): string {
  if (field?.type === 'multi_select') return splitChoices(value).join(', ')
  return value
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/**
 * Checks a participant's custom answers. Returns the first problem as a
 * sentence the participant can act on, or null when everything is fine.
 */
export function validateCustomAnswers(
  fields: WaiverCustomField[] | undefined,
  answers: Record<string, string>,
): string | null {
  for (const f of fields ?? []) {
    const raw = answers[customAnswerKey(f.id)] ?? ''
    const value = raw.trim()
    if (!value) {
      if (f.required) return `Please answer “${f.label}”.`
      continue
    }
    if (value.length > MAX_ANSWER_LENGTH) return `Your answer to “${f.label}” is too long.`
    if (f.type === 'email' && !EMAIL_RE.test(value)) return `Please enter a valid email for “${f.label}”.`
    if (f.type === 'number' && !Number.isFinite(Number(value))) return `Please enter a number for “${f.label}”.`
    if (f.type === 'phone' && value.replace(/\D/g, '').length < 7) return `Please enter a valid phone number for “${f.label}”.`
    if (f.type === 'yes_no' && value !== 'Yes' && value !== 'No') return `Please choose Yes or No for “${f.label}”.`
    if (f.type === 'select' && !(f.options ?? []).includes(value)) return `Please choose an option for “${f.label}”.`
    if (f.type === 'multi_select') {
      const opts = new Set(f.options ?? [])
      if (splitChoices(value).some(c => !opts.has(c))) return `Please choose from the options for “${f.label}”.`
    }
  }
  return null
}

/**
 * Tidies the builder's fields before saving and reports the first problem.
 * Drops empty options, trims text, and refuses a field the participant could
 * never answer (a choice question without choices).
 */
export function cleanCustomFields(
  fields: WaiverCustomField[],
): { fields: WaiverCustomField[]; error: string | null } {
  if (fields.length > MAX_CUSTOM_FIELDS) {
    return { fields, error: `A form can have at most ${MAX_CUSTOM_FIELDS} custom questions.` }
  }
  const out: WaiverCustomField[] = []
  const usedProfileKeys = new Set<string>()
  for (const f of fields) {
    const label = f.label.trim()
    if (!label) return { fields, error: 'Every custom question needs a label.' }
    const options = isChoiceType(f.type)
      ? Array.from(new Set((f.options ?? []).map(o => o.replace(/\n/g, ' ').trim()).filter(Boolean)))
      : undefined
    if (options && options.length === 0) return { fields, error: `Add at least one choice to “${label}”.` }
    if (options && options.length > MAX_OPTIONS) return { fields, error: `“${label}” has too many choices (max ${MAX_OPTIONS}).` }
    const profileKey = f.profileKey && PROFILE_DETAILS.some(d => d.key === f.profileKey) ? f.profileKey : null
    if (profileKey) {
      if (usedProfileKeys.has(profileKey)) {
        return { fields, error: `Only one question can save to “${profileDetailLabel(profileKey)}”.` }
      }
      usedProfileKeys.add(profileKey)
    }
    out.push({
      id: f.id,
      label,
      type: f.type,
      required: Boolean(f.required),
      placement: f.placement,
      ...(f.help?.trim() ? { help: f.help.trim() } : {}),
      ...(options ? { options } : {}),
      profileKey,
    })
  }
  return { fields: out, error: null }
}

export const WAIVER_FIELD_LABELS: { key: BuiltinWaiverField; label: string; hint: string }[] = [
  { key: 'dateOfBirth',      label: 'Date of birth',     hint: 'Also determines whether a guardian must countersign.' },
  { key: 'phone',            label: 'Phone number',      hint: 'Reachable on the day of the activity.' },
  { key: 'emergencyContact', label: 'Emergency contact', hint: 'Name and number of someone not on the trip.' },
  { key: 'medical',          label: 'Medical conditions', hint: 'Allergies, medication, conditions a guide should know.' },
  { key: 'address',          label: 'Home address',      hint: 'Occasionally required by insurers.' },
]

/**
 * A submission's answers as labelled rows, for the record panel and the
 * printout: built-in fields first, then the form's custom questions in the
 * order the operator set, then anything else on file under its raw key.
 * Labels come from the snapshot taken at signing, so renaming a question
 * later never relabels an old record.
 */
export function describeAnswers(
  fields: WaiverFields | undefined,
  answers: Record<string, string>,
): { key: string; label: string; value: string; profileLabel: string | null }[] {
  const rows: { key: string; label: string; value: string; profileLabel: string | null }[] = []
  const seen = new Set<string>()
  for (const f of WAIVER_FIELD_LABELS) {
    if (!(f.key in answers)) continue
    seen.add(f.key)
    rows.push({ key: f.key, label: f.label, value: answers[f.key] ?? '', profileLabel: null })
  }
  for (const f of fields?.custom ?? []) {
    const key = customAnswerKey(f.id)
    if (!(key in answers)) continue
    seen.add(key)
    rows.push({
      key, label: f.label, value: displayAnswer(f, answers[key] ?? ''),
      profileLabel: profileDetailLabel(f.profileKey),
    })
  }
  for (const [key, value] of Object.entries(answers)) {
    if (!seen.has(key)) rows.push({ key, label: key, value, profileLabel: null })
  }
  return rows
}
