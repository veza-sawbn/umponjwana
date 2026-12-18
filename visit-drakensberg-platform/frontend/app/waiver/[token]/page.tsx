'use client'

/**
 * /waiver/[token] — the participant's signing page.
 *
 * Public and unauthenticated: the token in the URL is the only credential,
 * and it reaches the database exclusively through vd_waiver_open /
 * vd_waiver_submit, which validate it server-side on every call.
 *
 * The token is either a participant's personal link or a supplier's shared
 * group link for a whole trip. A group link asks for the participant's own
 * details, signs through vd_waiver_link_submit, and can be signed again by
 * the next person on the same device.
 *
 * Designed mobile-first — most participants open this on a phone, often
 * outdoors, sometimes on a poor connection.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useParams } from 'next/navigation'
import Link from 'next/link'
import { CheckCircle, AlertCircle, Loader2, Eraser, UserPlus } from 'lucide-react'
import {
  openWaiver, submitWaiver, submitSharedWaiver, WAIVER_FIELD_LABELS,
  type OpenWaiver,
} from '@/lib/waivers'
import {
  customAnswerKey, joinChoices, splitChoices, validateCustomAnswers, PLACEMENT_SECTION_TITLE,
  type WaiverCustomField, type WaiverCustomFieldPlacement,
} from '@/lib/waiver-custom-fields'

const inp = 'w-full font-sans text-sm border border-black/15 rounded-lg px-3 py-2.5 outline-none focus:border-[#2d6a4f] bg-white'
const lbl = 'block font-sans text-xs tracking-[0.08em] uppercase text-black/40 mb-1.5'

const REASON_COPY: Record<string, { title: string; body: string }> = {
  not_found:      { title: 'This link isn\'t valid', body: 'Check that you copied the whole link from your email. If it still doesn\'t work, ask your operator to resend it.' },
  expired:        { title: 'This link has expired', body: 'Your operator can send you a fresh link to sign.' },
  already_signed: { title: 'Already signed', body: 'This waiver has been completed. There\'s nothing more you need to do.' },
  void:           { title: 'This waiver was withdrawn', body: 'Your operator withdrew this form. Contact them if you think that\'s a mistake.' },
  closed:         { title: 'This link is closed', body: 'Your operator is no longer collecting waivers through this link. Contact them if you still need to sign.' },
  full:           { title: 'Everyone has signed', body: 'This link has reached the number of signatures your operator expected. If you still need to sign, ask them for another link.' },
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

/** Age in whole years, or null when the date can't be read. */
function ageFrom(dob: string): number | null {
  if (!dob) return null
  const d = new Date(dob)
  if (Number.isNaN(d.getTime())) return null
  const now = new Date()
  let age = now.getFullYear() - d.getFullYear()
  const m = now.getMonth() - d.getMonth()
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age--
  return age
}

function SignaturePad({ onChange }: { onChange: (dataUrl: string | null) => void }) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const drawing = useRef(false)
  const [hasInk, setHasInk] = useState(false)

  // Size the bitmap to the element so strokes aren't stretched, and account
  // for device pixel ratio so the line stays crisp on phones.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const resize = () => {
      const rect = canvas.getBoundingClientRect()
      const dpr = window.devicePixelRatio || 1
      canvas.width = rect.width * dpr
      canvas.height = rect.height * dpr
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      ctx.scale(dpr, dpr)
      ctx.lineWidth = 2
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.strokeStyle = '#111'
    }
    resize()
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  }, [])

  const pos = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    return { x: e.clientX - rect.left, y: e.clientY - rect.top }
  }

  function start(e: React.PointerEvent<HTMLCanvasElement>) {
    e.currentTarget.setPointerCapture(e.pointerId)
    const ctx = canvasRef.current?.getContext('2d')
    if (!ctx) return
    const { x, y } = pos(e)
    ctx.beginPath()
    ctx.moveTo(x, y)
    drawing.current = true
  }

  function move(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!drawing.current) return
    const ctx = canvasRef.current?.getContext('2d')
    if (!ctx) return
    const { x, y } = pos(e)
    ctx.lineTo(x, y)
    ctx.stroke()
    if (!hasInk) setHasInk(true)
  }

  function end() {
    if (!drawing.current) return
    drawing.current = false
    const canvas = canvasRef.current
    if (canvas && hasInk) onChange(canvas.toDataURL('image/png'))
  }

  function clear() {
    const canvas = canvasRef.current
    const ctx = canvas?.getContext('2d')
    if (!canvas || !ctx) return
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    setHasInk(false)
    onChange(null)
  }

  return (
    <div>
      <canvas
        ref={canvasRef}
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={end}
        onPointerLeave={end}
        className="w-full h-40 border border-black/15 rounded-lg bg-white touch-none"
        style={{ touchAction: 'none' }}
      />
      <div className="flex items-center justify-between mt-1.5">
        <p className="font-sans text-xs text-black/35">Sign with your finger or mouse.</p>
        <button
          type="button"
          onClick={clear}
          className="inline-flex items-center gap-1 font-sans text-xs text-black/40 hover:text-black/70 transition-colors"
        >
          <Eraser size={12} /> Clear
        </button>
      </div>
    </div>
  )
}

/** One operator-defined question. Answers are always strings — see lib/waiver-custom-fields.ts. */
function CustomFieldInput({
  field, value, onChange,
}: {
  field: WaiverCustomField
  value: string
  onChange: (v: string) => void
}) {
  const id = `cf-${field.id}`
  let control: React.ReactNode
  switch (field.type) {
    case 'textarea':
      control = <textarea id={id} rows={3} value={value} onChange={e => onChange(e.target.value)} className={`${inp} resize-none`} />
      break
    case 'select':
      control = (
        <select id={id} value={value} onChange={e => onChange(e.target.value)} className={`${inp} h-[42px]`}>
          <option value="">Choose…</option>
          {(field.options ?? []).map(o => <option key={o} value={o}>{o}</option>)}
        </select>
      )
      break
    case 'multi_select': {
      const picked = new Set(splitChoices(value))
      control = (
        <div className="flex flex-wrap gap-2">
          {(field.options ?? []).map(o => {
            const on = picked.has(o)
            return (
              <button
                key={o}
                type="button"
                aria-pressed={on}
                onClick={() => {
                  const next = (field.options ?? []).filter(x => (x === o ? !on : picked.has(x)))
                  onChange(joinChoices(next))
                }}
                className={`font-sans text-sm px-3.5 py-2 rounded-full border transition-colors ${
                  on ? 'bg-[#2d6a4f] text-white border-[#2d6a4f]' : 'bg-white border-black/15 text-black/65'
                }`}
              >
                {o}
              </button>
            )
          })}
        </div>
      )
      break
    }
    case 'yes_no':
      control = (
        <div className="flex gap-2">
          {['Yes', 'No'].map(o => (
            <button
              key={o}
              type="button"
              aria-pressed={value === o}
              onClick={() => onChange(value === o ? '' : o)}
              className={`flex-1 font-sans text-sm py-2.5 rounded-lg border transition-colors ${
                value === o ? 'bg-[#2d6a4f] text-white border-[#2d6a4f]' : 'bg-white border-black/15 text-black/65'
              }`}
            >
              {o}
            </button>
          ))}
        </div>
      )
      break
    default:
      control = (
        <input
          id={id}
          type={field.type === 'phone' ? 'tel' : field.type === 'text' ? 'text' : field.type}
          inputMode={field.type === 'number' ? 'decimal' : undefined}
          value={value}
          onChange={e => onChange(e.target.value)}
          className={field.type === 'date'
            ? `${inp} appearance-none min-w-0 max-w-full h-[42px] [&::-webkit-date-and-time-value]:text-left`
            : inp}
        />
      )
  }
  return (
    <div>
      <label htmlFor={id} className={lbl}>
        {field.label}
        {!field.required && <span className="normal-case tracking-normal text-black/25"> optional</span>}
      </label>
      {control}
      {field.help && <p className="font-sans text-xs text-black/30 mt-1">{field.help}</p>}
      {field.profileKey && (
        <p className="font-sans text-[11px] text-[#2d6a4f]/80 mt-1">
          Also saved to your Visit Drakensberg traveller profile, so you needn&apos;t repeat it next time.
        </p>
      )}
    </div>
  )
}

export default function WaiverSigningPage() {
  const { token } = useParams<{ token: string }>()
  const [state, setState] = useState<OpenWaiver | null>(null)
  const [loading, setLoading] = useState(true)
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [acknowledged, setAcknowledged] = useState<Record<string, boolean>>({})
  const [signedName, setSignedName] = useState('')
  const [email, setEmail] = useState('')
  const [guardianName, setGuardianName] = useState('')
  const [signature, setSignature] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState('')
  // Bumped to remount the signature pad when a group link is signed again.
  const [formKey, setFormKey] = useState(0)
  const [signedCount, setSignedCount] = useState(0)

  useEffect(() => {
    openWaiver(token).then(s => {
      setState(s)
      if (s.ok) setSignedName(s.request.participantName ?? '')
      setLoading(false)
    })
  }, [token])

  const needsGuardian = useCallback(() => {
    if (!state?.ok || !state.template.fields.dateOfBirth) return false
    const age = ageFrom(answers.dateOfBirth ?? '')
    return age !== null && age < state.template.minorAge
  }, [state, answers.dateOfBirth])

  async function handleSubmit() {
    if (!state?.ok) return
    if (!signedName.trim()) { setError('Please type your full name to sign.'); return }
    if (state.shared && email.trim() && !EMAIL_RE.test(email.trim())) {
      setError('Please enter a valid email address, or leave it blank.')
      return
    }

    const customProblem = validateCustomAnswers(state.template.fields.custom, answers)
    if (customProblem) { setError(customProblem); return }

    const missing = state.template.clauses.find(
      c => c.required && !acknowledged[c.id],
    )
    if (missing) { setError('Please accept all required statements before signing.'); return }

    if (needsGuardian() && !guardianName.trim()) {
      setError('A parent or guardian must countersign for participants under ' + state.template.minorAge + '.')
      return
    }

    setError('')
    setSubmitting(true)
    try {
      const signed = {
        token,
        answers,
        acknowledged,
        signedName: signedName.trim(),
        signature,
        guardianName: needsGuardian() ? guardianName.trim() : null,
      }
      if (state.shared) {
        await submitSharedWaiver({ ...signed, participantEmail: email.trim() })
      } else {
        await submitWaiver(signed)
      }
      setSignedCount(n => n + 1)
      setDone(true)
      window.scrollTo({ top: 0, behavior: 'smooth' })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not submit this waiver. Please try again.')
    } finally {
      setSubmitting(false)
    }
  }

  if (loading) {
    return (
      <div className="min-h-screen bg-[#F7F5F2] flex items-center justify-center px-6">
        <p className="font-sans text-sm text-black/30">Loading your waiver…</p>
      </div>
    )
  }

  /** Group links only: clear the form so the next person can sign. */
  function signAnother() {
    setAnswers({})
    setAcknowledged({})
    setSignedName('')
    setEmail('')
    setGuardianName('')
    setSignature(null)
    setError('')
    setFormKey(k => k + 1)
    setDone(false)
    window.scrollTo({ top: 0 })
  }

  if (done) {
    const shared = Boolean(state?.ok && state.shared)
    return (
      <div className="min-h-screen bg-[#F7F5F2] flex items-center justify-center px-6 py-16">
        <div className="max-w-md text-center">
          <div className="w-16 h-16 bg-[#2d6a4f]/10 rounded-full flex items-center justify-center mx-auto mb-6">
            <CheckCircle size={28} className="text-[#2d6a4f]" />
          </div>
          <h1 className="font-display italic text-3xl text-black mb-3">Waiver signed</h1>
          <p className="font-sans text-sm text-black/50 leading-relaxed mb-8">
            Thank you. Your operator has received your signed waiver, so there is nothing
            further you need to do.
            {shared
              ? signedCount > 1 && ` ${signedCount} waivers have been signed on this device.`
              : ' Keep an eye on your inbox for trip details.'}
          </p>
          {shared && (
            <button
              onClick={signAnother}
              className="w-full mb-3 inline-flex items-center justify-center gap-2 bg-[#C9A96E] text-black px-6 py-3 font-sans text-sm font-medium rounded-lg hover:bg-[#b8965d] transition-colors"
            >
              <UserPlus size={15} /> Sign for another person
            </button>
          )}
          <Link
            href="/"
            className="inline-block bg-[#2d6a4f] text-white px-6 py-3 font-sans text-sm rounded-lg hover:bg-[#235a3f] transition-colors"
          >
            Visit Drakensberg
          </Link>
        </div>
      </div>
    )
  }

  if (!state?.ok) {
    const copy = REASON_COPY[state?.reason ?? 'not_found'] ?? REASON_COPY.not_found
    return (
      <div className="min-h-screen bg-[#F7F5F2] flex items-center justify-center px-6 py-16">
        <div className="max-w-md text-center">
          <div className="w-14 h-14 bg-amber-50 rounded-full flex items-center justify-center mx-auto mb-5">
            <AlertCircle size={24} className="text-amber-600" />
          </div>
          <h1 className="font-display italic text-2xl text-black mb-2">{copy.title}</h1>
          <p className="font-sans text-sm text-black/50 leading-relaxed">{copy.body}</p>
        </div>
      </div>
    )
  }

  const { request, template, supplierName } = state
  const customFields = template.fields.custom ?? []
  const customAt = (placement: WaiverCustomFieldPlacement) =>
    customFields.filter(f => (f.placement ?? 'details') === placement)
  const renderCustom = (f: WaiverCustomField) => (
    <CustomFieldInput
      key={f.id}
      field={f}
      value={answers[customAnswerKey(f.id)] ?? ''}
      onChange={v => setAnswers(a => ({ ...a, [customAnswerKey(f.id)]: v }))}
    />
  )
  const customSection = (placement: Exclude<WaiverCustomFieldPlacement, 'details'>) => {
    const list = customAt(placement)
    if (list.length === 0) return null
    return (
      <section className="bg-white border border-black/8 rounded-xl p-5 space-y-4">
        <h2 className="font-display italic text-lg text-black/90">{PLACEMENT_SECTION_TITLE[placement]}</h2>
        {list.map(renderCustom)}
      </section>
    )
  }

  return (
    <div className="min-h-screen bg-[#F7F5F2]">
      {/* Header */}
      {/* pt clears the site Navbar, which is fixed at h-16 over this page. */}
      <header className="bg-[#2d6a4f] text-white px-5 pt-24 pb-8 sm:px-8 sm:pt-28 sm:pb-10">
        <div className="max-w-2xl mx-auto">
          <p className="font-sans text-[10px] tracking-[0.2em] uppercase text-[#C9A96E] mb-2">
            {supplierName || 'Visit Drakensberg'}
          </p>
          <h1 className="font-display italic text-2xl sm:text-3xl mb-2">{template.title}</h1>
          <p className="font-sans text-sm text-white/60">
            {request.activityName}
            {request.serviceDate && ` · ${new Date(request.serviceDate).toLocaleDateString('en-ZA', {
              day: 'numeric', month: 'long', year: 'numeric',
            })}`}
          </p>
        </div>
      </header>

      <main className="max-w-2xl mx-auto px-5 sm:px-8 py-8 space-y-5">
        {template.intro && (
          <div className="bg-white border border-black/8 rounded-xl p-5">
            <p className="font-sans text-sm text-black/60 leading-relaxed whitespace-pre-wrap">
              {template.intro}
            </p>
          </div>
        )}

        {/* Participant details */}
        <section className="bg-white border border-black/8 rounded-xl p-5 space-y-4">
          <h2 className="font-display italic text-lg text-black/90">Your details</h2>

          {state.shared && (
            <p className="font-sans text-xs text-black/40 leading-relaxed -mt-1">
              Everyone on this trip signs their own waiver with this link.
              {template.fields.dateOfBirth &&
                ' If you\'re signing for a child, enter the child\'s details and countersign below.'}
            </p>
          )}

          <div>
            <label className={lbl}>Full name</label>
            <input
              value={signedName}
              onChange={e => setSignedName(e.target.value)}
              placeholder="As it appears on your ID"
              className={inp}
            />
          </div>

          {state.shared && (
            <div>
              <label className={lbl}>Email <span className="normal-case tracking-normal text-black/25">optional</span></label>
              <input
                type="email"
                value={email}
                onChange={e => setEmail(e.target.value)}
                placeholder="you@example.com"
                className={inp}
              />
              <p className="font-sans text-xs text-black/30 mt-1">So your operator can reach you about the trip.</p>
            </div>
          )}

          {WAIVER_FIELD_LABELS.filter(f => template.fields[f.key]).map(f => (
            <div key={f.key}>
              <label className={lbl}>{f.label}</label>
              {f.key === 'medical' || f.key === 'address' ? (
                <textarea
                  rows={3}
                  value={answers[f.key] ?? ''}
                  onChange={e => setAnswers(a => ({ ...a, [f.key]: e.target.value }))}
                  placeholder={f.key === 'medical' ? 'Allergies, medication, conditions, or "none"' : ''}
                  className={`${inp} resize-none`}
                />
              ) : (
                <input
                  type={f.key === 'dateOfBirth' ? 'date' : f.key === 'phone' ? 'tel' : 'text'}
                  value={answers[f.key] ?? ''}
                  onChange={e => setAnswers(a => ({ ...a, [f.key]: e.target.value }))}
                  // iOS Safari gives date inputs an intrinsic width wider than
                  // a phone card and an empty one a taller box; pin both.
                  className={f.key === 'dateOfBirth'
                    ? `${inp} appearance-none min-w-0 max-w-full h-[42px] [&::-webkit-date-and-time-value]:text-left`
                    : inp}
                />
              )}
              <p className="font-sans text-xs text-black/30 mt-1">{f.hint}</p>
            </div>
          ))}

          {customAt('details').map(renderCustom)}
        </section>

        {customSection('before_clauses')}

        {/* Clauses */}
        <section className="bg-white border border-black/8 rounded-xl p-5">
          <h2 className="font-display italic text-lg text-black/90 mb-3">Please read and accept</h2>
          <div className="space-y-3">
            {template.clauses.map(c => (
              <label key={c.id} className="flex items-start gap-3 cursor-pointer">
                <input
                  type="checkbox"
                  checked={Boolean(acknowledged[c.id])}
                  onChange={e => setAcknowledged(a => ({ ...a, [c.id]: e.target.checked }))}
                  className="accent-[#2d6a4f] mt-1 w-4 h-4 shrink-0"
                />
                <span className="font-sans text-sm text-black/65 leading-relaxed">
                  {c.text}
                  {!c.required && <span className="text-black/30"> (optional)</span>}
                </span>
              </label>
            ))}
          </div>
        </section>

        {customSection('after_clauses')}

        {/* Signature */}
        <section className="bg-white border border-black/8 rounded-xl p-5 space-y-4">
          <h2 className="font-display italic text-lg text-black/90">Signature</h2>
          <SignaturePad key={formKey} onChange={setSignature} />

          {needsGuardian() && (
            <div className="border border-amber-200 bg-amber-50 rounded-lg p-4">
              <p className="font-sans text-sm font-medium text-amber-800 mb-2">
                Guardian signature required
              </p>
              <p className="font-sans text-xs text-amber-700 leading-relaxed mb-3">
                This participant is under {template.minorAge}. A parent or guardian must
                countersign by entering their full name below.
              </p>
              <input
                value={guardianName}
                onChange={e => setGuardianName(e.target.value)}
                placeholder="Parent or guardian full name"
                className={inp}
              />
            </div>
          )}
        </section>

        {error && (
          <p className="font-sans text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-4 py-3">
            {error}
          </p>
        )}

        <button
          onClick={handleSubmit}
          disabled={submitting}
          className="w-full bg-[#C9A96E] text-black font-sans text-sm font-medium py-3.5 rounded-lg hover:bg-[#b8965d] transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
        >
          {submitting ? <><Loader2 size={15} className="animate-spin" /> Submitting…</> : 'Sign & submit waiver'}
        </button>

        <p className="font-sans text-xs text-black/30 text-center leading-relaxed pb-8">
          By submitting you confirm the information above is accurate and that you
          accept the statements you have ticked. A copy is sent to {supplierName || 'your operator'}.
        </p>
      </main>
    </div>
  )
}
