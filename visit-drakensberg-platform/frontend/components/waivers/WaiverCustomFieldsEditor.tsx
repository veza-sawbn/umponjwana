'use client'

/**
 * The "Custom questions" part of the waiver builder: operators add their own
 * questions, choose the kind of answer, where on the participant's form the
 * question appears, and optionally link it to a traveller-profile detail
 * (dietary requirements, allergies, …) so the answer is also saved to the
 * customer's profile.
 *
 * Field ids are created once here and never changed — see
 * lib/waiver-custom-fields.ts.
 */

import { useState } from 'react'
import { Plus, X, ArrowUp, ArrowDown, UserRound } from 'lucide-react'
import { newClauseId } from '@/lib/waivers'
import {
  CUSTOM_FIELD_TYPES, CUSTOM_FIELD_PLACEMENTS, PROFILE_DETAILS, MAX_CUSTOM_FIELDS,
  isChoiceType, profileDetailLabel,
  type WaiverCustomField, type WaiverCustomFieldType, type ProfileDetailKey,
} from '@/lib/waiver-custom-fields'

const inp = 'w-full font-sans text-sm border border-black/10 rounded-lg px-3 py-2 outline-none focus:border-[#C9A96E]/50 bg-white'
const sub = 'font-sans text-[11px] text-black/45 block mb-1'

function blankField(): WaiverCustomField {
  return { id: newClauseId(), label: '', type: 'text', required: false, placement: 'details', profileKey: null }
}

function fromProfileDetail(key: ProfileDetailKey): WaiverCustomField {
  const d = PROFILE_DETAILS.find(p => p.key === key)!
  return {
    id: newClauseId(),
    label: d.label,
    type: d.suggestedType,
    required: false,
    placement: 'details',
    profileKey: key,
    ...('suggestedOptions' in d ? { options: [...d.suggestedOptions] } : {}),
  }
}

function ChoiceEditor({ options, onChange }: { options: string[]; onChange: (o: string[]) => void }) {
  const [draft, setDraft] = useState('')
  function add() {
    const v = draft.trim()
    if (!v) return
    if (!options.includes(v)) onChange([...options, v])
    setDraft('')
  }
  return (
    <div>
      <span className={sub}>Choices</span>
      {options.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mb-2">
          {options.map(o => (
            <span key={o} className="inline-flex items-center gap-1 font-sans text-xs bg-[#F7F5F2] border border-black/8 rounded-full pl-2.5 pr-1.5 py-1">
              {o}
              <button
                type="button"
                onClick={() => onChange(options.filter(x => x !== o))}
                className="text-black/30 hover:text-red-500"
                aria-label={`Remove ${o}`}
              >
                <X size={11} />
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="flex gap-2">
        <input
          value={draft}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add() } }}
          placeholder="Add a choice…"
          className={inp}
        />
        <button
          type="button"
          onClick={add}
          className="shrink-0 font-sans text-xs px-3 rounded-lg border border-black/15 text-black/60 hover:border-[#C9A96E]/50"
        >
          Add
        </button>
      </div>
    </div>
  )
}

export default function WaiverCustomFieldsEditor({
  fields, onChange,
}: {
  fields: WaiverCustomField[]
  onChange: (fields: WaiverCustomField[]) => void
}) {
  const [showProfileMenu, setShowProfileMenu] = useState(false)
  const usedProfileKeys = new Set(fields.map(f => f.profileKey).filter(Boolean))
  const atLimit = fields.length >= MAX_CUSTOM_FIELDS

  function patch(id: string, p: Partial<WaiverCustomField>) {
    onChange(fields.map(f => (f.id === id ? { ...f, ...p } : f)))
  }
  function move(index: number, by: -1 | 1) {
    const to = index + by
    if (to < 0 || to >= fields.length) return
    const next = [...fields]
    ;[next[index], next[to]] = [next[to], next[index]]
    onChange(next)
  }
  function setType(f: WaiverCustomField, type: WaiverCustomFieldType) {
    onChange(fields.map(x => {
      if (x.id !== f.id) return x
      const next: WaiverCustomField = { ...x, type }
      if (isChoiceType(type)) next.options = x.options ?? []
      else delete next.options
      return next
    }))
  }

  return (
    <div>
      <label className="font-sans text-sm font-medium text-black/70 block mb-0.5">Custom questions</label>
      <p className="font-sans text-xs text-black/35 mb-2">
        Ask anything else you need — dietary needs, sizes, experience level. Link a question to
        the customer&apos;s profile to keep the answer on their traveller record.
      </p>

      <div className="space-y-2">
        {fields.map((f, i) => (
          <div key={f.id} className="border border-black/8 rounded-lg p-3 space-y-3">
            <div className="flex items-start gap-2">
              <div className="flex flex-col shrink-0 mt-1">
                <button
                  type="button" onClick={() => move(i, -1)} disabled={i === 0}
                  className="text-black/25 hover:text-black/60 disabled:opacity-30" aria-label="Move up"
                >
                  <ArrowUp size={13} />
                </button>
                <button
                  type="button" onClick={() => move(i, 1)} disabled={i === fields.length - 1}
                  className="text-black/25 hover:text-black/60 disabled:opacity-30" aria-label="Move down"
                >
                  <ArrowDown size={13} />
                </button>
              </div>
              <input
                value={f.label}
                onChange={e => patch(f.id, { label: e.target.value })}
                placeholder="Question, e.g. Do you have any dietary requirements?"
                className={`${inp} flex-1`}
              />
              <button
                type="button"
                onClick={() => onChange(fields.filter(x => x.id !== f.id))}
                className="text-black/20 hover:text-red-500 shrink-0 mt-2 transition-colors"
                aria-label="Remove question"
              >
                <X size={14} />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pl-6">
              <div>
                <span className={sub}>Answer type</span>
                <select
                  value={f.type}
                  onChange={e => setType(f, e.target.value as WaiverCustomFieldType)}
                  className={inp}
                >
                  {CUSTOM_FIELD_TYPES.map(t => <option key={t.value} value={t.value}>{t.label}</option>)}
                </select>
              </div>
              <div>
                <span className={sub}>Appears</span>
                <select
                  value={f.placement}
                  onChange={e => patch(f.id, { placement: e.target.value as WaiverCustomField['placement'] })}
                  className={inp}
                >
                  {CUSTOM_FIELD_PLACEMENTS.map(p => <option key={p.value} value={p.value}>{p.label}</option>)}
                </select>
                <span className="block font-sans text-[11px] text-black/30 mt-1">
                  {CUSTOM_FIELD_PLACEMENTS.find(p => p.value === f.placement)?.hint}
                </span>
              </div>
            </div>

            {isChoiceType(f.type) && (
              <div className="pl-6">
                <ChoiceEditor options={f.options ?? []} onChange={options => patch(f.id, { options })} />
              </div>
            )}

            <div className="pl-6">
              <span className={sub}>Help text <span className="text-black/25">optional</span></span>
              <input
                value={f.help ?? ''}
                onChange={e => patch(f.id, { help: e.target.value })}
                placeholder="Shown under the question"
                className={inp}
              />
            </div>

            <div className="pl-6">
              <span className={sub}>Save answer to customer profile</span>
              <select
                value={f.profileKey ?? ''}
                onChange={e => patch(f.id, { profileKey: (e.target.value || null) as ProfileDetailKey | null })}
                className={inp}
              >
                <option value="">Don&apos;t save — this waiver only</option>
                {PROFILE_DETAILS.map(d => (
                  <option
                    key={d.key}
                    value={d.key}
                    disabled={usedProfileKeys.has(d.key) && f.profileKey !== d.key}
                  >
                    {d.label}
                  </option>
                ))}
              </select>
              {f.profileKey && (
                <span className="flex items-start gap-1 font-sans text-[11px] text-[#2d6a4f] mt-1">
                  <UserRound size={11} className="mt-0.5 shrink-0" />
                  Saved as “{profileDetailLabel(f.profileKey)}” on the participant&apos;s traveller
                  profile (matched by email). The participant is told this on the form.
                </span>
              )}
            </div>

            <label className="flex items-center gap-2 pl-6 cursor-pointer">
              <input
                type="checkbox"
                checked={f.required}
                onChange={e => patch(f.id, { required: e.target.checked })}
                className="accent-[#C9A96E]"
              />
              <span className="font-sans text-xs text-black/40">Must be answered before the participant can submit</span>
            </label>
          </div>
        ))}
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 relative">
        <button
          type="button"
          disabled={atLimit}
          onClick={() => onChange([...fields, blankField()])}
          className="inline-flex items-center gap-1.5 font-sans text-xs text-[#2d6a4f] hover:underline disabled:opacity-40"
        >
          <Plus size={13} /> Add question
        </button>
        <button
          type="button"
          disabled={atLimit}
          onClick={() => setShowProfileMenu(v => !v)}
          className="inline-flex items-center gap-1.5 font-sans text-xs text-[#2d6a4f] hover:underline disabled:opacity-40"
        >
          <UserRound size={13} /> Add a profile detail
        </button>
        {showProfileMenu && (
          <div className="absolute left-0 top-7 z-10 bg-white border border-black/10 rounded-lg shadow-lg py-1 w-64">
            {PROFILE_DETAILS.map(d => (
              <button
                key={d.key}
                type="button"
                disabled={usedProfileKeys.has(d.key)}
                onClick={() => { onChange([...fields, fromProfileDetail(d.key)]); setShowProfileMenu(false) }}
                className="block w-full text-left font-sans text-sm px-3 py-2 hover:bg-[#F7F5F2] disabled:opacity-35 disabled:hover:bg-transparent"
              >
                {d.label}
                {usedProfileKeys.has(d.key) && <span className="text-xs text-black/35"> · already added</span>}
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
