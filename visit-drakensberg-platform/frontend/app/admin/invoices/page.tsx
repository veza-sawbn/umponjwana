'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import toast from 'react-hot-toast'
import { Search, RefreshCw, Plus, Printer, Trash2, X, FileText, Send, Pencil, Wallet, Save, Link2, Check, Eye, EyeOff, ShieldOff, RotateCw, KeyRound, Ban, RotateCcw, Building2, Tag, History, Lock } from 'lucide-react'
import {
  getInvoices, getFinanceSettings, sendInvoice, invoiceShareUrl, invoiceViewedLabel,
  revokeInvoiceLink, reissueInvoiceLink, voidInvoice, reissueInvoice, setInvoicePaymentSchedule,
  overrideInvoice, getInvoiceOverrides,
  type Invoice, type InvoiceWithOrder, type InvoiceOverride,
} from '@/lib/invoices'
import {
  amountDueNow, draftFromSchedule, parseSchedule, scheduleFromDraft, scheduleSummary, validateSchedule,
  type ScheduleDraft,
} from '@/lib/payment-schedule'
import PaymentScheduleEditor from '@/components/admin/PaymentScheduleEditor'
import {
  createOrder, updateOrder, getOrderLines, getOrderById, updateOrderCustomer, validateCustomerDetails,
  orderCustomerDetails,
  type OrderLineInput, type OrderLine, type OrderCustomerDetails, type MasterOrder,
} from '@/lib/orders'
import {
  getInvoiceDrafts, saveInvoiceDraft, deleteInvoiceDraft,
  type InvoiceDraft, type DraftLine, type DraftBilling,
} from '@/lib/invoice-drafts'
import {
  recordOrderPayment, getOrderPayments, type OrderPayment,
  PAYMENT_TYPES, PAYMENT_METHODS,
} from '@/lib/order-payments'
import { formatMoney } from '@/lib/allocation'
import { lineDiscountAmount, discountProblem, isWrittenOff, DEFAULT_DISCOUNT_REASON } from '@/lib/line-discount'
import { copyToClipboard } from '@/lib/clipboard'
import { useQuickParam } from '@/lib/admin-quick-param'
import { supabase } from '@/lib/auth'
import { getContacts, contactLabel, type Contact } from '@/lib/contacts'
import ContactPicker, { ContactAvatar } from '@/components/admin/contacts/ContactPicker'

// Invoice module: list every customer invoice and raise new ones manually
// (phone/walk-in/custom bookings). A manual invoice creates a full Master
// Order behind the scenes, so supplier allocation, ledger entries and
// payment tracking work exactly like a checkout order.
//
// Drafts are held separately in vd_invoice_drafts and touch none of that
// until issued — see lib/invoice-drafts.ts. Editing an unpaid invoice runs
// vd_update_order. Once a payment exists the same form overrides the invoice
// instead (vd_override_invoice): lines can still be added and removed, the
// payments stay, and staff must give a reason, kept in vd_invoice_overrides.

const STATUS_BADGE: Record<string, string> = {
  paid: 'bg-[#2d6a4f]/10 text-[#2d6a4f]',
  partial: 'bg-[#C9A96E]/15 text-[#8B6914]',
  unpaid: 'bg-gray-100 text-gray-500',
  refunded: 'bg-red-50 text-red-400',
  void: 'bg-red-50 text-red-400',
}

const CATEGORIES = ['accommodation', 'activity', 'tour', 'hike', 'event', 'shuttle', 'equipment', 'permit', 'levy', 'donation', 'meal', 'package', 'extra']

type Person = { id: string; full_name: string | null; email: string | null; role: string }

const emptyLine = (): DraftLine => ({ title: '', description: '', category: 'extra', quantity: '1', unitLabel: 'unit', unitPrice: '', supplierId: '' })

/** A line's price before any discount. */
function lineGross(l: DraftLine): number {
  return (parseFloat(l.unitPrice) || 0) * (parseFloat(l.quantity) || 0)
}
/** The rand discount the line carries (0 when it has none). */
function lineDiscount(l: DraftLine): number {
  return l.discountType ? lineDiscountAmount(lineGross(l), l.discountType, l.discountValue) : 0
}

const possessive = (name: string) => /s$/i.test(name) ? `${name}'` : `${name}'s`

/**
 * Per-line discount / write-off. For a bundled package: add the included
 * item as its own line (so its booking still reaches its supplier), then
 * write it off here; the customer's invoice shows the full price, the
 * discount and the reason.
 */
function LineDiscountEditor({ line, supplierName, onChange }: {
  line: DraftLine
  supplierName: string | null
  onChange: (patch: Partial<DraftLine>) => void
}) {
  const gross = lineGross(line)
  const discount = lineDiscount(line)
  const problem = discountProblem(gross, line.discountType, line.discountValue)
  const net = gross - discount

  if (!line.discountType) {
    return (
      <button type="button" onClick={() => onChange({ discountType: 'amount', discountValue: '', discountReason: '' })}
        className="mt-2 inline-flex items-center gap-1.5 font-sans text-xs text-[#2d6a4f] hover:underline">
        <Tag size={12} /> Discount or write off this item
      </button>
    )
  }

  const seg = (active: boolean) => `px-3 py-2 font-sans text-xs transition-colors ${active ? 'bg-[#2d6a4f] text-white' : 'text-gray-500 hover:bg-[#F7F5F2]'}`
  return (
    <div className="mt-2 border border-[#C9A96E]/40 bg-[#C9A96E]/5 p-2.5 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <p className="inline-flex items-center gap-1.5 font-sans text-[10px] tracking-[0.12em] uppercase text-[#8B6914]"><Tag size={11} /> Discount</p>
        <button type="button" aria-label="Remove discount"
          onClick={() => onChange({ discountType: undefined, discountValue: undefined, discountReason: undefined, discountFundedBy: undefined })}
          className="text-gray-400 hover:text-red-400"><X size={14} /></button>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-flex border border-gray-200 bg-white overflow-hidden">
          <button type="button" onClick={() => onChange({ discountType: 'amount' })} className={seg(line.discountType === 'amount')}>R</button>
          <button type="button" onClick={() => onChange({ discountType: 'percent' })} className={seg(line.discountType === 'percent')}>%</button>
        </div>
        <input value={line.discountValue ?? ''} onChange={e => onChange({ discountValue: e.target.value })} inputMode="decimal"
          placeholder={line.discountType === 'percent' ? '0–100' : 'Amount'}
          className={`w-28 border bg-white px-2 py-2 font-sans text-base sm:text-sm text-right focus:outline-none ${problem ? 'border-red-300' : 'border-gray-200'}`} />
        <button type="button"
          onClick={() => onChange({ discountType: 'percent', discountValue: '100', discountReason: line.discountReason || DEFAULT_DISCOUNT_REASON })}
          className="px-3 py-2 border border-gray-200 bg-white font-sans text-xs text-gray-600 hover:border-[#2d6a4f] hover:text-[#2d6a4f]">
          Write off in full (included)
        </button>
        <span className="font-sans text-xs text-gray-500">
          {problem ? <span className="text-red-500">{problem}</span>
            : <>Customer pays <strong className="text-gray-800">{formatMoney(net)}</strong>{discount > 0 && <> of <span className="line-through">{formatMoney(gross)}</span></>}</>}
        </span>
      </div>

      <input value={line.discountReason ?? ''} onChange={e => onChange({ discountReason: e.target.value })} maxLength={200}
        placeholder="Shown to the customer, e.g. Included in the Northern Mini Traverse package"
        className="w-full border border-gray-200 bg-white px-3 py-2 font-sans text-base sm:text-xs focus:outline-none" />

      {supplierName && (
        <div>
          <p className="font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1">Who covers the discount?</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
            {([
              ['platform', 'Visit Drakensberg', `${supplierName} is still paid on the full ${formatMoney(gross)}; the discount comes out of our margin.`],
              ['supplier', supplierName, `${possessive(supplierName)} payout is worked out on ${formatMoney(net)}${isWrittenOff(gross, discount) ? ', so they are paid nothing for it' : ''}.`],
            ] as const).map(([id, label, help]) => (
              <button type="button" key={id} onClick={() => onChange({ discountFundedBy: id })}
                className={`text-left border px-3 py-2 transition-colors ${line.discountFundedBy === id ? 'border-[#2d6a4f] bg-white' : 'border-gray-200 bg-white/60 hover:border-gray-300'}`}>
                <span className="flex items-center gap-2 font-sans text-xs text-gray-800">
                  <span className={`w-3 h-3 rounded-full border ${line.discountFundedBy === id ? 'border-[#2d6a4f] bg-[#2d6a4f]' : 'border-gray-300'}`} />
                  {label}
                </span>
                <span className="block font-sans text-[11px] text-gray-500 mt-0.5 leading-snug">{help}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}

function fmt(d?: string | null) {
  return d ? new Date(d).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'
}

/**
 * Copies the customer's invoice link — the one that opens without a login —
 * ready to paste into WhatsApp, SMS, or wherever the customer actually talks
 * to us. Emailing it stays available next to this; this is for every other
 * channel.
 */
function CopyLinkButton({ invoice, className, label = 'Copy link' }: {
  invoice: Invoice
  className: string
  label?: string
}) {
  const [copied, setCopied] = useState(false)
  const url = invoiceShareUrl(invoice)

  async function handleCopy() {
    if (await copyToClipboard(url)) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2500)
      toast.success(invoice.share_revoked_at
        ? 'Link copied, but it is revoked, so the customer will not be able to open it. Re-issue it first.'
        : 'Invoice link copied. Paste it into any conversation.')
    } else {
      toast.error('Your browser blocked the copy. The link is in this button\'s tooltip.')
    }
  }

  return (
    <button onClick={handleCopy} title={url} className={className}>
      {copied ? <Check size={13} /> : <Link2 size={13} />} {copied ? 'Copied' : label}
    </button>
  )
}

/**
 * Share-link manager for one invoice: the link itself, whether the customer
 * has opened it, and the two ways to take it back.
 *
 * A link that opens without a login is what makes invoices reachable over
 * email and WhatsApp — and is exactly why there has to be an undo when one
 * lands in the wrong conversation.
 */
function LinkModal({ invoice, onClose, onDone }: {
  invoice: Invoice
  onClose: () => void
  onDone: () => void
}) {
  const [busy, setBusy] = useState<'revoke' | 'reissue' | null>(null)
  const [confirmingRevoke, setConfirmingRevoke] = useState(false)
  const revoked = !!invoice.share_revoked_at
  // A never-revoked invoice opens on its own address, so there is no separate
  // secret to rotate — re-issuing it would change nothing the customer sees.
  // Once revoked, the address is closed for good and the link becomes a
  // rotatable token, which is what makes re-issue meaningful.
  const onBareAddress = invoice.share_id_access !== false
  const url = invoiceShareUrl(invoice)

  async function handleRevoke() {
    setBusy('revoke')
    try {
      await revokeInvoiceLink(invoice.id)
      toast.success('Link revoked. Any copy of it now opens nothing.')
      onDone(); onClose()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not revoke this link')
    } finally { setBusy(null) }
  }

  async function handleReissue() {
    setBusy('reissue')
    try {
      const token = await reissueInvoiceLink(invoice.id)
      // Built from the token just returned, not from the stale row — and
      // straight onto the clipboard, since re-issuing is only ever a step
      // towards sending the new link to someone.
      const fresh = invoiceShareUrl({ id: invoice.id, share_token: token, share_id_access: false })
      const copied = await copyToClipboard(fresh)
      toast.success(copied
        ? 'New link issued and copied. Send it on, as the revoked one stays dead.'
        : 'New link issued. Send it on, as the revoked one stays dead.')
      onDone(); onClose()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not re-issue this link')
    } finally { setBusy(null) }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-stretch sm:items-center justify-center sm:p-6" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-lg h-full sm:h-auto sm:max-h-[88vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="sticky top-0 z-10 bg-white border-b border-gray-100 px-4 sm:px-6 pt-4 sm:pt-6 pb-3 flex items-start justify-between gap-3">
          <div>
            <p className="font-sans text-[10px] tracking-[0.14em] uppercase text-gray-400">Invoice {invoice.invoice_number}</p>
            <h2 className="font-display italic text-xl sm:text-2xl">Share link</h2>
            <p className="hidden sm:block font-sans text-xs text-gray-400 mt-1">Opens without a login, so it can be sent over any channel.</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="p-1 text-gray-400 hover:text-gray-700"><X size={20} /></button>
        </div>

        <div className="px-4 sm:px-6 py-4 sm:py-5" style={{ paddingBottom: 'calc(1.25rem + env(safe-area-inset-bottom))' }}>
          <div className={`flex items-center gap-2 px-3 py-2 mb-4 font-sans text-xs ${
            revoked ? 'bg-red-50 text-red-500' : 'bg-[#2d6a4f]/8 text-[#2d6a4f]'}`}>
            {revoked ? <ShieldOff size={14} /> : <Link2 size={14} />}
            {revoked
              ? `Revoked ${fmt(invoice.share_revoked_at)} — nobody can open this invoice from a link.`
              : onBareAddress
                ? 'Active. Opens on its own address, no login needed.'
                : `Active since ${fmt(invoice.share_issued_at)} — replacement link, issued after a revoke.`}
          </div>

          <p className="font-sans text-[10px] tracking-[0.14em] uppercase text-gray-400 mb-1.5">The link</p>
          <div className="flex gap-2">
            <input
              readOnly
              value={url}
              onFocus={e => e.currentTarget.select()}
              aria-label="Invoice link"
              className="flex-1 min-w-0 border border-gray-200 px-3 py-2.5 font-mono text-xs text-gray-600 bg-[#F7F5F2] focus:outline-none"
            />
            {!revoked && (
              <CopyLinkButton
                invoice={invoice}
                className="shrink-0 inline-flex items-center gap-1.5 border border-gray-200 px-4 font-sans text-sm text-[#2d6a4f] hover:border-[#2d6a4f]"
              />
            )}
          </div>
          {revoked && (
            <p className="font-sans text-xs text-gray-400 mt-1.5">
              This address no longer opens anything. Issue a new link below to give the customer access again.
            </p>
          )}

          <p className="font-sans text-[10px] tracking-[0.14em] uppercase text-gray-400 mt-6 mb-1.5">Opened by the customer</p>
          <ViewedBadge invoice={invoice} />
          {invoice.first_viewed_at && (
            <p className="font-sans text-xs text-gray-400 mt-1">
              First opened {new Date(invoice.first_viewed_at).toLocaleString('en-ZA')}
              {Number(invoice.view_count ?? 0) > 1 ? ` · ${invoice.view_count} visits in total` : ''}
            </p>
          )}

          <div className="border-t border-gray-100 mt-6 pt-5 space-y-3">
            {/* Re-issuing an invoice that still opens on its own address would
                change nothing a customer can see — there is no second secret
                to rotate — so it is offered only where it does something. */}
            {!onBareAddress && (
              <div>
                <button
                  onClick={handleReissue}
                  disabled={busy !== null}
                  className="w-full inline-flex items-center justify-center gap-2 bg-[#2d6a4f] text-white px-5 py-2.5 font-sans text-sm hover:bg-[#245741] transition-colors disabled:opacity-60"
                >
                  <RotateCw size={14} /> {busy === 'reissue' ? 'Issuing…' : revoked ? 'Issue a new link' : 'Replace this link'}
                </button>
                <p className="font-sans text-xs text-gray-400 mt-1.5">
                  Mints a different link and copies it. Every earlier copy stays dead, so send the new one on.
                </p>
              </div>
            )}

            {!revoked && (
              <div>
                {confirmingRevoke ? (
                  <div className="flex gap-2">
                    <button
                      onClick={handleRevoke}
                      disabled={busy !== null}
                      className="flex-1 inline-flex items-center justify-center gap-2 bg-red-500 text-white px-5 py-2.5 font-sans text-sm hover:bg-red-600 transition-colors disabled:opacity-60"
                    >
                      <ShieldOff size={14} /> {busy === 'revoke' ? 'Revoking…' : 'Yes, revoke it'}
                    </button>
                    <button onClick={() => setConfirmingRevoke(false)} className="px-5 py-2.5 border border-gray-200 font-sans text-sm text-gray-500">
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    onClick={() => setConfirmingRevoke(true)}
                    disabled={busy !== null}
                    className="w-full inline-flex items-center justify-center gap-2 border border-gray-200 px-5 py-2.5 font-sans text-sm text-red-500 hover:border-red-300 transition-colors disabled:opacity-60"
                  >
                    <ShieldOff size={14} /> Revoke link
                  </button>
                )}
                <p className="font-sans text-xs text-gray-400 mt-1.5">
                  Use when a link reached the wrong person. The customer loses access until a new one is issued
                  {onBareAddress && ', and this address never opens the invoice again, as the replacement is a different link'}.
                </p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/** Whether the customer has actually opened the link we sent them. */
function ViewedBadge({ invoice, className = '' }: { invoice: Invoice; className?: string }) {
  const seen = !!invoice.first_viewed_at
  return (
    <span
      title={seen
        ? `First opened ${new Date(invoice.first_viewed_at as string).toLocaleString('en-ZA')}`
        : 'The customer has not opened their invoice link yet'}
      className={`inline-flex items-center gap-1.5 font-sans text-xs ${seen ? 'text-[#2d6a4f]' : 'text-gray-400'} ${className}`}
    >
      {seen ? <Eye size={12} /> : <EyeOff size={12} />}
      {invoiceViewedLabel(invoice)}
    </span>
  )
}

/** Under the status badge: what the customer owes next on a deposit or split invoice. */
function ScheduleNote({ invoice, className = '' }: { invoice: Invoice; className?: string }) {
  const schedule = parseSchedule(invoice.payment_schedule)
  if (!schedule || invoice.status === 'void' || Number(invoice.balance) <= 0) return null
  const next = amountDueNow(schedule, Number(invoice.total), Number(invoice.amount_paid))
  if (!next.label) return null
  return (
    <p className={`font-sans text-[11px] text-gray-500 whitespace-nowrap ${className}`} title={scheduleSummary(schedule)}>
      {next.label}: {formatMoney(next.amount, invoice.currency)}{next.dueDate ? ` by ${fmt(next.dueDate)}` : ''}
    </p>
  )
}

/** "Overridden 19 Dec" under an invoice's status — the reason is in the override form's history. */
function OverriddenNote({ invoice, className = '' }: { invoice: Invoice; className?: string }) {
  if (!invoice.overridden_at) return null
  return (
    <p className={`inline-flex items-center gap-1 font-sans text-[11px] text-[#8B6914] whitespace-nowrap ${className}`}
      title="Lines changed after payment. Open Override to see why.">
      <History size={11} /> Overridden {fmt(invoice.overridden_at)}
    </p>
  )
}

/**
 * Top of the form when overriding a part-paid invoice: what has been paid,
 * where the balance lands, the required reason, and earlier overrides.
 */
function OverridePanel({ invoice, paid, total, newBalance, refundOwing, reason, onReason, history, hasSettled, hasTips }: {
  invoice: Invoice
  paid: number
  total: number
  newBalance: number
  refundOwing: number
  reason: string
  onReason: (v: string) => void
  history: InvoiceOverride[]
  hasSettled: boolean
  hasTips: boolean
}) {
  const cur = invoice.currency
  return (
    <div className="border border-[#C9A96E]/50 bg-[#C9A96E]/5 p-3 sm:p-4 mb-5">
      <p className="font-sans text-sm text-gray-800 font-medium">This invoice has taken payment</p>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-3">
        {([
          ['Was', formatMoney(Number(invoice.total), cur)],
          ['Paid so far', formatMoney(paid, cur)],
          ['New total', formatMoney(total, cur)],
          refundOwing > 0 ? ['Refund owing', formatMoney(refundOwing, cur)] : ['New balance', formatMoney(newBalance, cur)],
        ] as const).map(([label, value]) => (
          <div key={label}>
            <p className="font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400">{label}</p>
            <p className={`font-sans text-sm ${label === 'Refund owing' ? 'text-red-500' : 'text-gray-800'}`}>{value}</p>
          </div>
        ))}
      </div>
      <ul className="font-sans text-xs text-gray-500 mt-3 space-y-0.5 list-disc ml-4">
        <li>Payments already received stay on the invoice; the balance is worked out from the new total.</li>
        {refundOwing > 0 && <li className="text-red-500">The new total is below what has been paid, so the difference is recorded as owed back to the customer.</li>}
        {hasSettled && <li>Lines already allocated to a supplier for payout are locked.</li>}
        {hasTips && <li>The guest&apos;s gratuity stays on the invoice as it is.</li>}
      </ul>

      <label className="block font-sans text-[10px] tracking-[0.12em] uppercase text-gray-500 mt-4 mb-1.5">
        Reason for the override (required, kept on record)
      </label>
      <textarea value={reason} onChange={e => onReason(e.target.value)} rows={2} maxLength={1000}
        placeholder="e.g. Customer added a second night at Didima and dropped the Cathedral Peak hike"
        className={`w-full border bg-white px-3 py-2 font-sans text-base sm:text-sm resize-none focus:outline-none ${reason.trim() ? 'border-gray-200' : 'border-[#C9A96E]'}`} />

      {history.length > 0 && (
        <div className="mt-4">
          <p className="inline-flex items-center gap-1.5 font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1.5">
            <History size={11} /> Earlier overrides
          </p>
          <ul className="divide-y divide-gray-100 border border-gray-100 bg-white">
            {history.map(h => (
              <li key={h.id} className="px-3 py-2">
                <p className="font-sans text-xs text-gray-800">{h.reason}</p>
                <p className="font-sans text-[11px] text-gray-400 mt-0.5">
                  {new Date(h.created_at).toLocaleString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}
                  {' · '}{formatMoney(Number(h.previous?.total ?? 0), cur)} → {formatMoney(Number(h.next?.total ?? 0), cur)}
                  {' · '}{[
                    h.lines_added ? `${h.lines_added} added` : '',
                    h.lines_removed ? `${h.lines_removed} removed` : '',
                    h.lines_changed ? `${h.lines_changed} changed` : '',
                  ].filter(Boolean).join(', ') || 'wording only'}
                  {Number(h.refund_due) > 0 ? ` · refund owing ${formatMoney(Number(h.refund_due), cur)}` : ''}
                  {h.schedule_cleared ? ' · payment terms cleared' : ''}
                </p>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

/**
 * An issued invoice opened for editing, with its order so the customer and
 * billing details can be changed too (null if the order could not be read).
 */
type EditingInvoice = { invoice: Invoice; lines: OrderLine[]; order: MasterOrder | null }

/**
 * The last nine digits of a phone number, for matching a contact saved
 * without an email: "082 999 0000" and "+27 82 999 0000" are the same number.
 * '' when there are too few digits to be a real number.
 */
const phoneKey = (s: string | null | undefined) => {
  const d = (s ?? '').replace(/\D/g, '')
  return d.length >= 9 ? d.slice(-9) : ''
}

/** Create / edit / draft form. `editing` switches it to updating an issued invoice. */
/**
 * Registered accounts as contacts — what the picker shows when the contact
 * book (vd_contacts, 20261031_platform_contacts.sql) isn't there yet.
 */
function contactsFromProfiles(people: Person[]): Contact[] {
  return people.filter(p => p.email).map(p => ({
    id: p.id, name: p.full_name ?? '', email: p.email, phone: '', userId: p.id,
    isCompany: false, company: '', vatNumber: '', registrationNumber: '', address: '',
    sources: ['account'], invoiceCount: 0, lastInvoicedAt: null, createdAt: '',
  }))
}

function InvoiceModal({ contacts, contactsLoading, suppliers, draft, editing, onClose, onDone }: {
  contacts: Contact[]
  contactsLoading: boolean
  suppliers: Person[]
  draft?: InvoiceDraft
  editing?: EditingInvoice
  onClose: () => void
  onDone: () => void
}) {
  // Who the invoice is for. Picking a contact fills the fields below, which
  // stay editable (a Wix contact may have no email yet); "Add New Contact"
  // starts them blank. Either way the customer lands in the contact book
  // automatically once the invoice is issued (vd_contacts_on_invoice).
  const [contactId, setContactId] = useState<string | null>(null)
  // The customer the form opened with: a draft's, or an issued invoice's order.
  const originalCustomer: OrderCustomerDetails | null = editing?.order ? orderCustomerDetails(editing.order) : null
  const [enteringNew, setEnteringNew] = useState(
    !!draft && !draft.user_id && !!(draft.customer_name || draft.customer_email || draft.customer_phone))
  // The registered account the order belongs to, when the contact has one.
  const [customerId, setCustomerId] = useState(draft?.user_id ?? editing?.order?.user_id ?? '')
  const [guestName, setGuestName] = useState(
    draft?.customer_name ?? originalCustomer?.name ?? editing?.lines[0]?.customer_name ?? '')
  const [guestEmail, setGuestEmail] = useState(draft?.customer_email ?? originalCustomer?.email ?? '')
  const [guestPhone, setGuestPhone] = useState(draft?.customer_phone ?? originalCustomer?.phone ?? '')
  const [billing, setBilling] = useState<DraftBilling>(() => ({
    isCompany: false, company: '', vatNumber: '', registrationNumber: '', address: '',
    ...(draft?.customer_billing ?? {}),
    ...(originalCustomer ? {
      isCompany: originalCustomer.isCompany, company: originalCustomer.company,
      vatNumber: originalCustomer.vatNumber, registrationNumber: originalCustomer.registrationNumber,
      address: originalCustomer.address,
    } : {}),
  }))
  const setBill = (patch: Partial<DraftBilling>) => setBilling(b => ({ ...b, ...patch }))
  // Only worth a round trip when there is something beyond name and email.
  const hasBilling = billing.isCompany || !!billing.address.trim()
  const selectedContact = contacts.find(c => c.id === contactId) ?? null

  // A draft or an issued invoice remembers the customer, not the contact:
  // find them in the book once it has loaded — by account, then email, then
  // phone (Wix contacts often have only a number).
  const openedWith = draft
    ? { userId: draft.user_id, email: draft.customer_email, phone: draft.customer_phone }
    : editing?.order
      ? { userId: editing.order.user_id, email: editing.order.customer_email, phone: originalCustomer?.phone ?? '' }
      : null
  useEffect(() => {
    if (!openedWith || contactId || contacts.length === 0) return
    const email = (openedWith.email ?? '').trim().toLowerCase()
    const digits = phoneKey(openedWith.phone)
    const match =
      (openedWith.userId && contacts.find(c => c.userId === openedWith.userId))
      || (email && contacts.find(c => c.email === email))
      || (digits && contacts.find(c => phoneKey(c.phone) === digits))
      || null
    if (match) { setContactId(match.id); setEnteringNew(false) }
    // openedWith is derived from props that never change while the form is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [contacts, contactId])

  function chooseContact(c: Contact) {
    setContactId(c.id)
    setEnteringNew(false)
    // An issued invoice stays on the account it was raised against; only its
    // customer details change.
    if (!editing) setCustomerId(c.userId ?? '')
    setGuestName(c.name || c.company || '')
    setGuestEmail(c.email ?? '')
    setGuestPhone(c.phone)
    // Billing belongs to the customer: switching contacts replaces it with
    // the new contact's details (blank if it has none), so one company's
    // name, VAT number or address can never carry over onto another
    // customer's invoice.
    setBilling({
      isCompany: c.isCompany,
      company: c.company,
      vatNumber: c.vatNumber,
      registrationNumber: c.registrationNumber,
      address: c.address,
    })
  }

  function startNewContact() {
    setContactId(null)
    setEnteringNew(true)
    if (!editing) setCustomerId('')
    setGuestName(''); setGuestEmail(''); setGuestPhone('')
    setBilling({ isCompany: false, company: '', vatNumber: '', registrationNumber: '', address: '' })
  }

  const showCustomerFields = enteringNew || !!selectedContact || !!guestName || !!guestEmail
  // An issued invoice opens with its order's trip and dates: saving sends
  // them back, so blank fields would clear them on the order.
  const [tripName, setTripName] = useState(draft?.trip_name ?? editing?.order?.trip_name ?? '')
  const [travelStart, setTravelStart] = useState(draft?.travel_start ?? editing?.order?.travel_start ?? '')
  const [travelEnd, setTravelEnd] = useState(draft?.travel_end ?? editing?.order?.travel_end ?? '')
  const [lines, setLines] = useState<DraftLine[]>(() => {
    if (draft?.lines?.length) return draft.lines
    // Gratuities are carried over by the database untouched, so they are not
    // offered for editing.
    const editable = editing?.lines.filter(l => l.category !== 'tip') ?? []
    if (editable.length) {
      return editable.map(l => ({
        lineId: l.id,
        title: l.title,
        description: l.description ?? '',
        category: l.category,
        quantity: String(l.quantity),
        unitLabel: l.unit_label,
        unitPrice: String(l.unit_price),
        supplierId: l.supplier_id ?? '',
        ...(Number(l.discount_amount) > 0 ? {
          discountType: 'amount' as const,
          discountValue: String(Number(l.discount_amount)),
          discountReason: l.discount_reason ?? '',
          discountFundedBy: l.discount_funded_by ?? 'supplier',
        } : {}),
      }))
    }
    return [emptyLine()]
  })
  const [rates, setRates] = useState({ serviceFeeRate: 0.12, vatRate: 0.15, currency: 'ZAR' })
  // An issued invoice opens with the fee and VAT it was issued with, pinned in
  // the override boxes, so opening and saving it never re-prices it at the
  // default rates (a fee-free, zero-rated package would otherwise gain 12%
  // and 15%). Clearing a box goes back to the configured rate.
  const issuedAmount = (v: number | string | null | undefined) =>
    v === null || v === undefined || v === '' ? '' : String(Number(v))
  const [feeOverride, setFeeOverride] = useState(
    draft?.fee_override ?? (editing ? issuedAmount(editing.invoice.service_fee) : ''))
  const [taxOverride, setTaxOverride] = useState(
    draft?.tax_override ?? (editing ? issuedAmount(editing.invoice.tax_amount) : ''))
  const [scheduleDraft, setScheduleDraft] = useState<ScheduleDraft>(
    () => draftFromSchedule(draft ? draft.payment_schedule : editing?.invoice.payment_schedule))
  const [busy, setBusy] = useState('')

  // An invoice that has taken money is overridden rather than edited: the
  // payments stay where they are, the lines change, and a reason goes on record.
  const overriding = !!editing && Number(editing.invoice.amount_paid) > 0
  const [overrideReason, setOverrideReason] = useState('')
  const [history, setHistory] = useState<InvoiceOverride[]>([])
  const editingInvoiceId = editing?.invoice.id
  useEffect(() => {
    if (editingInvoiceId) getInvoiceOverrides(editingInvoiceId).then(setHistory)
  }, [editingInvoiceId])
  // Lines already allocated or settled to their supplier: the payout is fixed,
  // so the price, quantity and supplier can't change and the line can't go.
  const settledLineIds = useMemo(() => new Set(
    overriding
      ? (editing?.lines ?? [])
          .filter(l => l.category !== 'tip' && (l.settlement_id || (l.settlement_status && l.settlement_status !== 'unsettled')))
          .map(l => l.id)
      : []), [overriding, editing])
  const isSettled = (l: DraftLine) => !!l.lineId && settledLineIds.has(l.lineId)
  // Gratuities stay on the invoice, outside the service fee and VAT.
  const tips = (editing?.lines ?? [])
    .filter(l => l.category === 'tip')
    .reduce((s, l) => s + Number(l.gross_amount) - Number(l.discount_amount), 0)
  const amountPaid = Number(editing?.invoice.amount_paid ?? 0)

  useEffect(() => { getFinanceSettings().then(setRates) }, [])

  const itemsGross = lines.reduce((s, l) => s + lineGross(l), 0)
  const savings = lines.reduce((s, l) => s + lineDiscount(l), 0)
  const subtotal = itemsGross - savings
  const serviceFee = feeOverride !== '' ? (parseFloat(feeOverride) || 0) : Math.round(subtotal * rates.serviceFeeRate)
  const tax = taxOverride !== '' ? (parseFloat(taxOverride) || 0) : Math.round((subtotal + serviceFee) * rates.vatRate)
  const total = subtotal + serviceFee + tax + tips
  const schedule = scheduleFromDraft(scheduleDraft, total)
  const newBalance = Math.max(total - amountPaid, 0)
  const refundOwing = Math.max(amountPaid - total, 0)

  function setLine(i: number, patch: Partial<DraftLine>) {
    setLines(ls => ls.map((l, idx) => idx === i ? { ...l, ...patch } : l))
  }

  // A line already on the invoice is kept even at R0: dropping it here would
  // remove it from the order.
  const validLines = lines.filter(l => l.title.trim() && (parseFloat(l.unitPrice) > 0 || !!l.lineId))

  function buildLines(): OrderLineInput[] {
    return validLines.map(l => ({
      ...(overriding && l.lineId ? { lineId: l.lineId } : {}),
      supplierId: l.supplierId || null,
      supplierName: l.supplierId
        ? (suppliers.find(s => s.id === l.supplierId)?.full_name || 'Supplier')
        : 'Visit Drakensberg',
      category: l.category,
      title: l.title.trim(),
      description: l.description.trim() || undefined,
      serviceDate: travelStart || undefined,
      endDate: travelEnd || undefined,
      quantity: parseFloat(l.quantity) || 1,
      unitLabel: l.unitLabel || 'unit',
      unitPrice: parseFloat(l.unitPrice) || 0,
      grossAmount: (parseFloat(l.unitPrice) || 0) * (parseFloat(l.quantity) || 1),
      ...(lineDiscount(l) > 0 ? {
        discountAmount: lineDiscount(l),
        discountFundedBy: l.supplierId ? (l.discountFundedBy ?? 'supplier') : 'platform',
        discountReason: (l.discountReason ?? '').trim() || DEFAULT_DISCOUNT_REASON,
      } : {}),
    }))
  }

  async function handleSaveDraft() {
    if (validLines.length === 0 && !guestName.trim() && !customerId) {
      toast.error('Add a customer or a line before saving a draft.'); return
    }
    setBusy('draft')
    try {
      await saveInvoiceDraft({
        user_id: customerId || null,
        guest: !customerId,
        customer_name: guestName.trim(),
        customer_email: guestEmail.trim(),
        customer_phone: guestPhone.trim(),
        trip_name: tripName.trim(),
        travel_start: travelStart || null,
        travel_end: travelEnd || null,
        currency: rates.currency,
        lines,
        fee_override: feeOverride,
        tax_override: taxOverride,
        notes: '',
        payment_schedule: schedule,
        customer_billing: hasBilling ? billing : null,
      }, draft?.id)
      toast.success('Draft saved.')
      onDone(); onClose()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save draft')
    } finally { setBusy('') }
  }

  async function submit() {
    const isGuest = !customerId
    // An issued invoice whose order couldn't be read keeps its customer as is.
    const editsCustomer = !editing || !!editing.order
    if (editsCustomer) {
      if (!showCustomerFields) { toast.error('Select a contact, or add a new one.'); return }
      if (!guestName.trim()) { toast.error('Enter the customer name.'); return }
      if (!guestEmail.trim() || !guestEmail.includes('@')) {
        toast.error(selectedContact && !selectedContact.email
          ? 'This contact has no email address yet. Add one to send the invoice.'
          : 'Enter a valid customer email.')
        return
      }
    }
    if (validLines.length === 0) { toast.error('Add at least one line with a title and price.'); return }
    for (const l of validLines) {
      const problem = discountProblem(lineGross(l), l.discountType, l.discountValue)
      if (problem) { toast.error(`Discount on "${l.title.trim()}": ${problem.toLowerCase()}.`); return }
      if (lineDiscount(l) > 0 && l.supplierId && !l.discountFundedBy) {
        toast.error(`Choose who covers the discount on "${l.title.trim()}".`); return
      }
    }
    // The details vd_update_order_customer will write once the order exists.
    const typedCustomer: OrderCustomerDetails = {
      name: guestName.trim(),
      email: guestEmail.trim(),
      phone: guestPhone.trim(),
      isCompany: billing.isCompany,
      company: billing.company.trim(),
      vatNumber: billing.vatNumber.trim(),
      registrationNumber: billing.registrationNumber.trim(),
      address: billing.address.trim(),
    }
    // Editing: only write the customer when something about them changed.
    const customerChanged = !!editing?.order && !!originalCustomer
      && JSON.stringify(typedCustomer) !== JSON.stringify({
        ...originalCustomer,
        name: originalCustomer.name.trim(), email: originalCustomer.email.trim(), phone: originalCustomer.phone.trim(),
        company: originalCustomer.company.trim(), vatNumber: originalCustomer.vatNumber.trim(),
        registrationNumber: originalCustomer.registrationNumber.trim(), address: originalCustomer.address.trim(),
      })
    const customerDetails: OrderCustomerDetails | null = editing ? (customerChanged ? typedCustomer : null) : !hasBilling ? null : {
      name: guestName.trim(),
      email: guestEmail.trim(),
      phone: guestPhone.trim(),
      isCompany: billing.isCompany,
      company: billing.company.trim(),
      vatNumber: billing.vatNumber.trim(),
      registrationNumber: billing.registrationNumber.trim(),
      address: billing.address.trim(),
    }
    if (customerDetails) {
      const problem = validateCustomerDetails(customerDetails)
      if (problem) { toast.error(problem); return }
    }
    const scheduleError = validateSchedule(schedule, total)
    if (scheduleError) { toast.error(scheduleError); return }
    if (overriding && !overrideReason.trim()) {
      toast.error('Give the reason for overriding this invoice. It is kept on record.'); return
    }

    setBusy('submit')
    try {
      const orderLines = buildLines()
      // The invoice document keeps the descriptions the customer should see.
      const invoiceLines = orderLines.map(l => ({
        title: l.title,
        description: l.description ?? '',
        category: l.category,
        quantity: l.quantity,
        unitLabel: l.unitLabel ?? 'unit',
        unitPrice: l.unitPrice,
        total: (l.grossAmount ?? l.unitPrice * l.quantity) - (l.discountAmount ?? 0),
        ...(l.discountAmount ? {
          grossTotal: l.grossAmount ?? l.unitPrice * l.quantity,
          discount: l.discountAmount,
          discountLabel: l.discountReason ?? '',
        } : {}),
      }))

      if (editing) {
        const orderPatch = {
          tripName: tripName.trim() || undefined,
          travelStart: travelStart || undefined,
          travelEnd: travelEnd || undefined,
          serviceFeeOverride: feeOverride,
          taxOverride: taxOverride,
        }
        // Part-paid: override, keeping the payments. Unpaid: the plain edit.
        const overridden = overriding
          ? await overrideInvoice(editing.invoice.id, orderPatch, orderLines, overrideReason.trim())
          : null
        const res = overridden ?? await updateOrder(editing.invoice.order_id, orderPatch, orderLines, { invoiceLines })
        // A changed customer goes on the order the invoice reads from — the
        // same validated, audited path as the Orders page, which also keeps
        // the contact book in step.
        if (customerDetails) {
          try { await updateOrderCustomer(editing.invoice.order_id, customerDetails) }
          catch (e) {
            toast.error(`Invoice ${res.invoiceNumber} updated, but the customer details were not (${e instanceof Error ? e.message : 'unknown error'}).`, { duration: 10000 })
            onDone(); onClose(); return
          }
        }
        // Only touch the terms when there are, or were, any — so a plain
        // invoice still saves on a database without the schedules migration.
        if (schedule || editing.invoice.payment_schedule) {
          try { await setInvoicePaymentSchedule(editing.invoice.id, schedule) }
          catch (e) {
            toast.error(`Invoice ${res.invoiceNumber} updated, but its payment terms were not: ${e instanceof Error ? e.message : 'unknown error'}`, { duration: 8000 })
            onDone(); onClose(); return
          }
        }
        if (overridden && overridden.refundDue > 0) {
          toast.success(`Invoice ${res.invoiceNumber} overridden. The customer has paid ${formatMoney(overridden.refundDue)} more than the new total; that is now owed back to them. Use Email to send them the amended invoice.`, { duration: 10000 })
        } else if (overridden) {
          toast.success(`Invoice ${res.invoiceNumber} overridden. ${formatMoney(overridden.balance)} left to pay. Use Email to send the customer the amended invoice.`, { duration: 8000 })
        } else {
          toast.success(`Invoice ${res.invoiceNumber} updated.`)
        }
      } else {
        const res = await createOrder(
          {
            guest: isGuest || undefined,
            customerName: guestName.trim(),
            customerEmail: guestEmail.trim(),
            tripName: tripName.trim() || 'Manual invoice',
            travelStart: travelStart || undefined,
            travelEnd: travelEnd || undefined,
            subtotal, serviceFee, taxAmount: tax, total,
            serviceFeeOverride: feeOverride,
            taxOverride: taxOverride,
            value: guestPhone.trim() ? { manual: true, customerPhone: guestPhone.trim() } : { manual: true },
          },
          orderLines,
          { invoiceLines, userId: isGuest ? undefined : customerId },
        )
        // Company billing goes on the order the invoice reads from. The order
        // exists either way, so a failure here is reported, not rolled back.
        if (customerDetails) {
          try { await updateOrderCustomer(res.orderId, customerDetails) }
          catch (e) {
            toast.error(`Invoice ${res.invoiceNumber} created, but the company details were not saved (${e instanceof Error ? e.message : 'unknown error'}). Add them from Orders.`, { duration: 10000 })
          }
        }
        if (schedule) {
          try { await setInvoicePaymentSchedule(res.invoiceId, schedule) }
          catch (e) {
            // The invoice exists either way; say so, and how to finish the job.
            toast.error(`Invoice ${res.invoiceNumber} created, but its payment terms were not saved (${e instanceof Error ? e.message : 'unknown error'}). Set them from Payments.`, { duration: 10000 })
            if (draft) await deleteInvoiceDraft(draft.id).catch(() => {})
            onDone(); onClose(); return
          }
        }
        toast.success(`Invoice ${res.invoiceNumber} created.`)
        if (draft) await deleteInvoiceDraft(draft.id).catch(() => {})
      }
      onDone(); onClose()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Invoice save failed')
    } finally { setBusy('') }
  }

  return (
    // Full-screen sheet on a phone, centred dialog from sm up. The header and
    // the total/action bar stay pinned so neither is ever a scroll away.
    <div className="fixed inset-0 z-50 bg-black/50 flex items-stretch sm:items-center justify-center sm:p-6" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-5xl h-full sm:h-auto sm:max-h-[88vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="sticky top-0 z-10 bg-white border-b border-gray-100 px-4 sm:px-6 pt-4 sm:pt-6 pb-3 flex items-start justify-between gap-3">
          <div>
            <p className="font-sans text-[10px] tracking-[0.14em] uppercase text-gray-400">Invoice Module</p>
            <h2 className="font-display italic text-xl sm:text-2xl">
              {overriding ? `Override ${editing!.invoice.invoice_number}` : editing ? `Edit ${editing.invoice.invoice_number}` : draft ? 'Edit Draft' : 'New Invoice'}
            </h2>
            <p className="hidden sm:block font-sans text-xs text-gray-400 mt-1">
              {overriding
                ? 'Add or remove items on an invoice that has taken payment. Payments received stay on the invoice; the reason is kept on record.'
                : editing
                ? 'Re-prices the order, supplier allocations and ledger.'
                : 'Creates a Master Order with supplier allocations, ledger entries and a single customer invoice.'}
            </p>
          </div>
          <button onClick={onClose} aria-label="Close" className="p-1 text-gray-400 hover:text-gray-700"><X size={20} /></button>
        </div>

        <div className="px-4 sm:px-6 py-4 sm:py-5">
        {overriding && editing && (
          <OverridePanel
            invoice={editing.invoice}
            paid={amountPaid}
            total={total}
            newBalance={newBalance}
            refundOwing={refundOwing}
            reason={overrideReason}
            onReason={setOverrideReason}
            history={history}
            hasSettled={settledLineIds.size > 0}
            hasTips={tips > 0}
          />
        )}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-5">
          {editing && !editing.order ? (
            <div className="md:col-span-2 bg-[#F7F5F2] border border-gray-200 px-4 py-3">
              <p className="font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1">Customer</p>
              <p className="font-sans text-sm text-gray-700">{editing.lines[0]?.customer_name || '—'}</p>
              <p className="font-sans text-xs text-gray-400 mt-0.5">The order could not be loaded, so the customer can only be changed from Orders.</p>
            </div>
          ) : (
            <div className="md:col-span-2">
              <label className="block font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1.5">Customer</label>
              <ContactPicker contacts={contacts} loading={contactsLoading} selected={selectedContact}
                onSelect={chooseContact} onAddNew={startNewContact} />
              {showCustomerFields && (
                <div className="mt-3 border border-gray-200 bg-[#F7F5F2] p-3">
                  <div className="flex items-center gap-2 mb-3">
                    {selectedContact ? <ContactAvatar contact={selectedContact} size={22} /> : null}
                    <p className="font-sans text-xs text-gray-500 flex-1 min-w-0">
                      {selectedContact
                        ? <>Invoicing <strong className="text-gray-700">{contactLabel(selectedContact)}</strong>{customerId ? ' (registered account)' : ''}. Changes here apply to this invoice and update the contact.{editing && selectedContact.userId && selectedContact.userId !== editing.order?.user_id ? ' The invoice stays on the account it was raised against.' : ''}</>
                        : enteringNew
                          ? (editing
                              ? 'New contact. Saved to your contacts when you save these changes.'
                              : 'New contact. Saved to your contacts automatically when the invoice is issued.')
                          : 'Customer details for this invoice.'}
                    </p>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div>
                      <label className="block font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1.5">Customer Name</label>
                      <input value={guestName} onChange={e => setGuestName(e.target.value)} placeholder="Full name" className="w-full border border-gray-200 bg-white px-3 py-2.5 font-sans text-base sm:text-sm focus:outline-none" />
                    </div>
                    <div>
                      <label className="block font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1.5">Customer Email</label>
                      <input type="email" value={guestEmail} onChange={e => setGuestEmail(e.target.value)} placeholder="name@example.com"
                        className={`w-full border bg-white px-3 py-2.5 font-sans text-base sm:text-sm focus:outline-none ${selectedContact && !guestEmail.trim() ? 'border-[#C9A96E]' : 'border-gray-200'}`} />
                      {selectedContact && !guestEmail.trim() && (
                        <p className="font-sans text-[10px] text-[#8B6914] mt-1">No email on this contact. Add one to send the invoice.</p>
                      )}
                    </div>
                    <div>
                      <label className="block font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1.5">Customer Phone (optional)</label>
                      <input type="tel" value={guestPhone} onChange={e => setGuestPhone(e.target.value)} placeholder="+27 82 000 0000" className="w-full border border-gray-200 bg-white px-3 py-2.5 font-sans text-base sm:text-sm focus:outline-none" />
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
          {(!editing || !!editing.order) && (
            <div className="md:col-span-2 border border-gray-200 p-3">
              <label className="inline-flex items-center gap-2 font-sans text-sm text-gray-700 cursor-pointer">
                <input type="checkbox" checked={billing.isCompany} onChange={e => setBill({ isCompany: e.target.checked })}
                  className="accent-[#2d6a4f] w-4 h-4" />
                <Building2 size={14} className="text-gray-400" /> Bill to a company
              </label>
              {billing.isCompany && (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-3 mt-3">
                  <div className="md:col-span-3">
                    <label className="block font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1.5">Company Name</label>
                    <input value={billing.company} onChange={e => setBill({ company: e.target.value })} maxLength={200}
                      placeholder="e.g. Acme Tours (Pty) Ltd" className="w-full border border-gray-200 px-3 py-2.5 font-sans text-base sm:text-sm focus:outline-none" />
                  </div>
                  <div>
                    <label className="block font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1.5">VAT Number</label>
                    <input value={billing.vatNumber} onChange={e => setBill({ vatNumber: e.target.value })} maxLength={30}
                      placeholder="4xxxxxxxxx" className="w-full border border-gray-200 px-3 py-2.5 font-sans text-base sm:text-sm focus:outline-none" />
                  </div>
                  <div>
                    <label className="block font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1.5">Company Registration Number</label>
                    <input value={billing.registrationNumber} onChange={e => setBill({ registrationNumber: e.target.value })} maxLength={40}
                      placeholder="2019/123456/07" className="w-full border border-gray-200 px-3 py-2.5 font-sans text-base sm:text-sm focus:outline-none" />
                  </div>
                </div>
              )}
              <div className="mt-3">
                <label className="block font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1.5">Billing Address (optional)</label>
                <textarea value={billing.address} onChange={e => setBill({ address: e.target.value })} rows={2} maxLength={500}
                  placeholder="Street, town, postal code" className="w-full border border-gray-200 px-3 py-2 font-sans text-base sm:text-sm resize-none focus:outline-none" />
              </div>
              <p className="font-sans text-[10px] text-gray-400 mt-1.5">
                {billing.isCompany
                  ? 'The invoice is addressed to the company, with the customer above as the contact person.'
                  : 'Printed under the customer on the tax invoice.'}
              </p>
            </div>
          )}
          <div>
            <label className="block font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1.5">Trip Name</label>
            <input value={tripName} onChange={e => setTripName(e.target.value)} placeholder="e.g. Champagne Valley weekend" className="w-full border border-gray-200 px-3 py-2.5 font-sans text-base sm:text-sm focus:outline-none" />
          </div>
          <div>
            <label className="block font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1.5">Travel Start</label>
            <input type="date" value={travelStart} onChange={e => setTravelStart(e.target.value)} className="w-full border border-gray-200 px-3 py-2.5 font-sans text-base sm:text-sm focus:outline-none" />
          </div>
          <div>
            <label className="block font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1.5">Travel End</label>
            <input type="date" value={travelEnd} onChange={e => setTravelEnd(e.target.value)} className="w-full border border-gray-200 px-3 py-2.5 font-sans text-base sm:text-sm focus:outline-none" />
          </div>
        </div>

        <p className="font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-2">Line Items</p>
        <div className="space-y-3 mb-3">
          {lines.map((l, i) => {
            const settled = isSettled(l)
            return (
            <div key={i} className="border border-gray-100 bg-[#FCFBFA] p-2.5">
              {settled && (
                <p className="inline-flex items-center gap-1.5 font-sans text-[11px] text-[#8B6914] mb-2">
                  <Lock size={11} /> Already allocated to its supplier for payout. The wording can change; the price, quantity and supplier can&apos;t, and it can&apos;t be removed.
                </p>
              )}
              {/* Six columns on a phone (title / category+supplier / qty+price+delete),
                  the original twelve-column row from md up. */}
              <div className="grid grid-cols-6 md:grid-cols-12 gap-2 items-center">
                <input value={l.title} onChange={e => setLine(i, { title: e.target.value })} placeholder="Service title" className="col-span-6 md:col-span-4 border border-gray-200 px-3 py-2.5 md:py-2 font-sans text-base sm:text-sm focus:outline-none" />
                <select value={l.category} onChange={e => setLine(i, { category: e.target.value })} className="col-span-3 md:col-span-2 border border-gray-200 bg-white px-2 py-2.5 md:py-2 font-sans text-sm md:text-xs capitalize focus:outline-none">
                  {CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
                <select value={l.supplierId} disabled={settled} onChange={e => setLine(i, { supplierId: e.target.value })} className="col-span-3 md:col-span-3 border border-gray-200 bg-white px-2 py-2.5 md:py-2 font-sans text-sm md:text-xs focus:outline-none disabled:bg-gray-50 disabled:text-gray-400">
                  <option value="">Visit Drakensberg (platform)</option>
                  {suppliers.map(s => <option key={s.id} value={s.id}>{s.full_name || s.email}</option>)}
                </select>
                <input value={l.quantity} disabled={settled} onChange={e => setLine(i, { quantity: e.target.value })} inputMode="decimal" placeholder="Qty" className="col-span-2 md:col-span-1 border border-gray-200 px-2 py-2.5 md:py-2 font-sans text-base sm:text-sm text-right focus:outline-none disabled:bg-gray-50 disabled:text-gray-400" />
                <input value={l.unitPrice} disabled={settled} onChange={e => setLine(i, { unitPrice: e.target.value })} inputMode="decimal" placeholder="Unit R" className="col-span-3 md:col-span-1 border border-gray-200 px-2 py-2.5 md:py-2 font-sans text-base sm:text-sm text-right focus:outline-none disabled:bg-gray-50 disabled:text-gray-400" />
                <button onClick={() => setLines(ls => ls.length > 1 ? ls.filter((_, idx) => idx !== i) : ls)} disabled={settled} aria-label="Remove line" className="col-span-1 py-2 text-gray-300 hover:text-red-400 disabled:invisible flex justify-center"><Trash2 size={16} /></button>
              </div>
              <textarea
                value={l.description}
                onChange={e => setLine(i, { description: e.target.value })}
                rows={2}
                placeholder="Description, appears beneath the title on the customer's invoice (optional)"
                className="mt-2 w-full border border-gray-200 px-3 py-2 font-sans text-sm md:text-xs resize-none focus:outline-none"
              />
              {settled ? (
                lineDiscount(l) > 0 && (
                  <p className="mt-2 font-sans text-xs text-gray-500">Discount −{formatMoney(lineDiscount(l))}{l.discountReason ? ` · ${l.discountReason}` : ''}</p>
                )
              ) : (
                <LineDiscountEditor line={l} onChange={patch => setLine(i, patch)}
                  supplierName={l.supplierId ? (suppliers.find(s => s.id === l.supplierId)?.full_name || 'The supplier') : null} />
              )}
            </div>
            )
          })}
        </div>
        <button onClick={() => setLines(ls => [...ls, emptyLine()])} className="inline-flex items-center gap-1.5 py-2 font-sans text-sm md:text-xs text-[#2d6a4f] hover:underline mb-6">
          <Plus size={14} /> Add line
        </button>

        <div className="border border-gray-200 p-3 mb-2">
          <div className="flex items-end gap-3">
            <div>
              <label className="block font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1">Service fee</label>
              <input value={feeOverride} onChange={e => setFeeOverride(e.target.value)} inputMode="decimal" placeholder={String(serviceFee)} className="w-24 border border-gray-200 px-2 py-2 font-sans text-base sm:text-sm text-right focus:outline-none" />
            </div>
            <div>
              <label className="block font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-1">VAT</label>
              <input value={taxOverride} onChange={e => setTaxOverride(e.target.value)} inputMode="decimal" placeholder={String(tax)} className="w-24 border border-gray-200 px-2 py-2 font-sans text-base sm:text-sm text-right focus:outline-none" />
            </div>
          </div>
          <p className="font-sans text-[10px] text-gray-400 mt-2">
            Leave fee/VAT blank to use the configured rates. Any value entered, including 0, is applied exactly.
          </p>
        </div>

        <div className="mt-4">
          <PaymentScheduleEditor value={scheduleDraft} onChange={setScheduleDraft} total={total} currency={rates.currency} />
        </div>
        </div>

        <div
          className="sticky bottom-0 bg-white border-t border-gray-200 px-4 sm:px-6 py-3 flex flex-col sm:flex-row sm:flex-wrap sm:items-end sm:justify-between gap-3"
          style={{ paddingBottom: 'calc(0.75rem + env(safe-area-inset-bottom))' }}
        >
          <div className="sm:text-right">
            {savings > 0 && (
              <p className="font-sans text-xs text-gray-500">
                Items {formatMoney(itemsGross)} · <span className="text-[#2d6a4f]">Package savings −{formatMoney(savings)}</span>
              </p>
            )}
            <p className="font-sans text-xs text-gray-500">Subtotal {formatMoney(subtotal)} · Fee {formatMoney(serviceFee)} · VAT {formatMoney(tax)}{tips > 0 && <> · Gratuity {formatMoney(tips)}</>}</p>
            <p className="font-display italic text-xl sm:text-2xl text-[#2d6a4f]">Total {formatMoney(total)}</p>
            {overriding && (
              <p className="font-sans text-xs text-gray-500">
                Paid {formatMoney(amountPaid)} · {refundOwing > 0
                  ? <span className="text-red-500">Refund owing {formatMoney(refundOwing)}</span>
                  : <>Balance {formatMoney(newBalance)}</>}
              </p>
            )}
            {schedule && !validateSchedule(schedule, total) && (
              <p className="font-sans text-xs text-gray-500">{scheduleSummary(schedule)} · first payment {formatMoney(amountDueNow(schedule, total, 0).amount)}</p>
            )}
          </div>
          <div className="flex gap-2">
            {!editing && (
              <button onClick={handleSaveDraft} disabled={!!busy}
                className={`flex-1 sm:flex-none inline-flex items-center justify-center gap-1.5 px-5 py-3 font-sans text-sm border transition-colors ${busy ? 'border-gray-100 text-gray-300 cursor-not-allowed' : 'border-gray-200 text-gray-600 hover:border-[#2d6a4f] hover:text-[#2d6a4f]'}`}>
                <Save size={14} /> {busy === 'draft' ? 'Saving…' : 'Save as Draft'}
              </button>
            )}
            <button onClick={submit} disabled={!!busy}
              className={`flex-1 sm:flex-none px-6 py-3 font-sans text-sm transition-colors ${busy ? 'bg-gray-100 text-gray-400 cursor-not-allowed' : 'bg-[#2d6a4f] text-white hover:bg-[#245741]'}`}>
              {busy === 'submit' ? 'Saving…' : overriding ? 'Save Override' : editing ? 'Save Changes' : draft ? 'Issue Invoice' : 'Create Invoice'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

/** Payment history + record-a-payment panel for one invoice. */
function PaymentsModal({ invoice, onClose, onDone }: {
  invoice: Invoice
  onClose: () => void
  onDone: () => void
}) {
  const [payments, setPayments] = useState<OrderPayment[]>([])
  const [loading, setLoading] = useState(true)
  const [amount, setAmount] = useState('')
  const [type, setType] = useState<string>('payment')
  const [method, setMethod] = useState<string>('eft')
  const [reference, setReference] = useState('')
  const [busy, setBusy] = useState(false)
  const [scheduleDraft, setScheduleDraft] = useState<ScheduleDraft>(() => draftFromSchedule(invoice.payment_schedule))
  const [savedSchedule, setSavedSchedule] = useState(() => parseSchedule(invoice.payment_schedule))
  const [savingTerms, setSavingTerms] = useState(false)

  async function load() {
    setLoading(true)
    setPayments(await getOrderPayments(invoice.order_id))
    setLoading(false)
  }
  useEffect(() => { load() }, [invoice.order_id])

  const paid = payments.filter(p => p.direction === 'in').reduce((s, p) => s + Number(p.amount), 0)
  const refunded = payments.filter(p => p.direction === 'out').reduce((s, p) => s + Number(p.amount), 0)
  const outstanding = Number(invoice.total) - paid + refunded
  const total = Number(invoice.total)
  const editedSchedule = scheduleFromDraft(scheduleDraft, total)
  const termsChanged = JSON.stringify(editedSchedule) !== JSON.stringify(savedSchedule)
  const dueNow = amountDueNow(savedSchedule, total, paid - refunded)

  async function saveTerms() {
    const problem = validateSchedule(editedSchedule, total)
    if (problem) { toast.error(problem); return }
    setSavingTerms(true)
    try {
      await setInvoicePaymentSchedule(invoice.id, editedSchedule)
      setSavedSchedule(editedSchedule)
      toast.success(editedSchedule ? 'Payment terms saved. The customer\'s invoice now shows them.' : 'Back to pay in full.')
      onDone()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not save the payment terms')
    } finally { setSavingTerms(false) }
  }

  async function submit() {
    const value = parseFloat(amount)
    if (!value || value <= 0) { toast.error('Enter an amount greater than zero.'); return }
    setBusy(true)
    try {
      await recordOrderPayment({ orderId: invoice.order_id, amount: value, type, method, reference: reference.trim() })
      toast.success('Payment recorded. Receipt emailed to the customer.')
      setAmount(''); setReference('')
      await load()
      onDone()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not record payment')
    } finally { setBusy(false) }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-stretch sm:items-center justify-center sm:p-6" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-2xl h-full sm:h-auto sm:max-h-[88vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="sticky top-0 z-10 bg-white border-b border-gray-100 px-4 sm:px-6 pt-4 sm:pt-6 pb-3 flex items-start justify-between gap-3">
          <div>
            <p className="font-sans text-[10px] tracking-[0.14em] uppercase text-gray-400">Invoice {invoice.invoice_number}</p>
            <h2 className="font-display italic text-xl sm:text-2xl">Payments</h2>
            <p className="hidden sm:block font-sans text-xs text-gray-400 mt-1">Record a deposit, instalment or partial payment. Each one issues its own receipt.</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="p-1 text-gray-400 hover:text-gray-700"><X size={20} /></button>
        </div>

        <div
          className="px-4 sm:px-6 py-4 sm:py-5"
          style={{ paddingBottom: 'calc(1.25rem + env(safe-area-inset-bottom))' }}
        >
        <div className="grid grid-cols-3 gap-2 sm:gap-3 mb-6">
          {[
            { label: 'Invoice total', value: formatMoney(Number(invoice.total), invoice.currency) },
            { label: 'Received', value: formatMoney(paid - refunded, invoice.currency) },
            { label: 'Outstanding', value: formatMoney(outstanding, invoice.currency) },
          ].map(s => (
            <div key={s.label} className="border border-gray-200 p-2.5 sm:p-3">
              <p className="font-display italic text-base sm:text-lg text-[#000000] break-words">{s.value}</p>
              <p className="font-sans text-[10px] tracking-[0.1em] uppercase text-gray-400 mt-0.5">{s.label}</p>
            </div>
          ))}
        </div>

        {invoice.status !== 'void' && (
          <div className="mb-6">
            <PaymentScheduleEditor
              value={scheduleDraft}
              onChange={setScheduleDraft}
              total={total}
              currency={invoice.currency}
              amountPaid={paid - refunded}
            />
            {termsChanged && (
              <div className="flex gap-2 mt-2">
                <button onClick={saveTerms} disabled={savingTerms}
                  className={`px-5 py-2.5 font-sans text-sm transition-colors ${savingTerms ? 'bg-gray-100 text-gray-400 cursor-not-allowed' : 'bg-[#2d6a4f] text-white hover:bg-[#245741]'}`}>
                  {savingTerms ? 'Saving…' : 'Save payment terms'}
                </button>
                <button onClick={() => setScheduleDraft(draftFromSchedule(savedSchedule))} disabled={savingTerms}
                  className="px-5 py-2.5 border border-gray-200 font-sans text-sm text-gray-500">
                  Discard
                </button>
              </div>
            )}
          </div>
        )}

        <div className="border border-gray-200 p-3 sm:p-4 mb-6">
          <p className="font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-3">Record payment / refund / credit</p>
          {savedSchedule && dueNow.label && dueNow.amount > 0 && (
            <button
              onClick={() => {
                setAmount(String(dueNow.amount))
                if (savedSchedule.kind === 'deposit' && dueNow.label === savedSchedule.instalments[0].label && paid - refunded <= 0) setType('deposit')
                else setType(dueNow.amount >= outstanding ? 'payment' : 'installment')
              }}
              className="mb-3 inline-flex items-center gap-1.5 font-sans text-xs text-[#2d6a4f] hover:underline"
            >
              Fill in next due: {dueNow.label} · {formatMoney(dueNow.amount, invoice.currency)}
            </button>
          )}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 sm:gap-3">
            <input value={amount} onChange={e => setAmount(e.target.value)} placeholder="Amount" inputMode="decimal"
              className="border border-gray-200 px-3 py-2.5 md:py-2 font-sans text-base sm:text-sm text-right focus:outline-none" />
            <select value={type} onChange={e => setType(e.target.value)} className="border border-gray-200 bg-white px-2 py-2.5 md:py-2 font-sans text-sm md:text-xs capitalize focus:outline-none">
              {PAYMENT_TYPES.map(t => <option key={t} value={t}>{t.replace('_', ' ')}</option>)}
            </select>
            <select value={method} onChange={e => setMethod(e.target.value)} className="border border-gray-200 bg-white px-2 py-2.5 md:py-2 font-sans text-sm md:text-xs capitalize focus:outline-none">
              {PAYMENT_METHODS.map(m => <option key={m} value={m}>{m.replace('_', ' ')}</option>)}
            </select>
            <input value={reference} onChange={e => setReference(e.target.value)} placeholder="Reference"
              className="border border-gray-200 px-3 py-2.5 md:py-2 font-sans text-base sm:text-sm focus:outline-none" />
          </div>
          <button onClick={submit} disabled={busy}
            className={`mt-3 w-full sm:w-auto px-5 py-3 sm:py-2.5 font-sans text-sm transition-colors ${busy ? 'bg-gray-100 text-gray-400 cursor-not-allowed' : 'bg-[#2d6a4f] text-white hover:bg-[#245741]'}`}>
            {busy ? 'Recording…' : 'Record'}
          </button>
        </div>

        <p className="font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400 mb-2">History</p>
        {loading ? (
          <p className="font-sans text-sm text-gray-400 py-6 text-center">Loading…</p>
        ) : payments.length === 0 ? (
          <p className="font-sans text-sm text-gray-400 py-6 text-center">No payments recorded yet.</p>
        ) : (
          <>
            {/* Phones get a stacked list; the table returns at sm. */}
            <div className="sm:hidden divide-y divide-gray-100 border-t border-gray-100">
              {payments.map(p => (
                <div key={p.id} className="py-3 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="font-sans text-sm capitalize text-gray-700">{p.type.replace('_', ' ')} · <span className="text-gray-400">{p.method.replace('_', ' ')}</span></p>
                    <p className="font-sans text-xs text-gray-400">{fmt(p.created_at)}{p.reference ? ` · ${p.reference}` : ''}</p>
                  </div>
                  <p className={`font-sans text-sm shrink-0 ${p.direction === 'out' ? 'text-red-400' : 'text-[#2d6a4f]'}`}>
                    {p.direction === 'out' ? '−' : ''}{formatMoney(Number(p.amount), p.currency)}
                  </p>
                </div>
              ))}
            </div>
            <table className="hidden sm:table w-full">
              <thead><tr className="border-b border-gray-100">
                {['Date', 'Type', 'Method', 'Reference', 'Amount'].map(h =>
                  <th key={h} className="text-left px-2 py-2 font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400">{h}</th>)}
              </tr></thead>
              <tbody className="divide-y divide-gray-100">
                {payments.map(p => (
                  <tr key={p.id}>
                    <td className="px-2 py-2.5 font-sans text-xs text-gray-500">{fmt(p.created_at)}</td>
                    <td className="px-2 py-2.5 font-sans text-xs capitalize">{p.type.replace('_', ' ')}</td>
                    <td className="px-2 py-2.5 font-sans text-xs capitalize text-gray-500">{p.method.replace('_', ' ')}</td>
                    <td className="px-2 py-2.5 font-mono text-[11px] text-gray-400">{p.reference || '—'}</td>
                    <td className={`px-2 py-2.5 font-sans text-sm text-right ${p.direction === 'out' ? 'text-red-400' : 'text-[#2d6a4f]'}`}>
                      {p.direction === 'out' ? '−' : ''}{formatMoney(Number(p.amount), p.currency)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        </div>
      </div>
    </div>
  )
}

/**
 * Two-step confirmation for voiding an invoice that was erroneously recorded
 * as paid. Reverses the iKhokha payment records, resets balances, and marks
 * the invoice 'void'. The staff member must provide a reason — it is stored
 * in the audit trail and on the reversed payment rows.
 *
 * After voiding, a "Reissue" action becomes available on the void row so
 * the customer can receive a fresh, correctly-numbered invoice to pay.
 */
function VoidModal({ invoice, onClose, onDone }: {
  invoice: Invoice
  onClose: () => void
  onDone: () => void
}) {
  const [reason, setReason] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)

  async function handleVoid() {
    if (!reason.trim()) { toast.error('Please enter a reason before voiding.'); return }
    setBusy(true)
    try {
      await voidInvoice(invoice.id, reason.trim())
      toast.success(`Invoice ${invoice.invoice_number} voided. Use Reissue to send the customer a corrected invoice.`)
      onDone(); onClose()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not void this invoice')
    } finally { setBusy(false) }
  }

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-stretch sm:items-center justify-center sm:p-6" onClick={onClose}>
      <div className="bg-white w-full sm:max-w-lg h-full sm:h-auto sm:max-h-[88vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="sticky top-0 z-10 bg-white border-b border-gray-100 px-4 sm:px-6 pt-4 sm:pt-6 pb-3 flex items-start justify-between gap-3">
          <div>
            <p className="font-sans text-[10px] tracking-[0.14em] uppercase text-gray-400">Invoice {invoice.invoice_number}</p>
            <h2 className="font-display italic text-xl sm:text-2xl">Void invoice</h2>
            <p className="hidden sm:block font-sans text-xs text-gray-400 mt-1">Reverses erroneous payments and resets balances to pre-payment state.</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="p-1 text-gray-400 hover:text-gray-700"><X size={20} /></button>
        </div>

        <div className="px-4 sm:px-6 py-4 sm:py-5" style={{ paddingBottom: 'calc(1.25rem + env(safe-area-inset-bottom))' }}>
          {/* Summary of what will be reversed */}
          <div className="bg-red-50 border border-red-200 p-4 mb-5">
            <p className="font-sans text-sm font-semibold text-red-700 mb-1">What this does</p>
            <ul className="font-sans text-xs text-red-600 space-y-1 list-disc ml-4">
              <li>Marks all inbound payments on this order as <strong>reversed</strong></li>
              <li>Resets the invoice balance back to <strong>{formatMoney(Number(invoice.total), invoice.currency)} outstanding</strong></li>
              <li>Restores the order to <strong>unpaid</strong> status</li>
              <li>Marks the invoice itself as <strong>void</strong></li>
              <li>Writes reversal entries in the double-entry ledger</li>
            </ul>
            <p className="font-sans text-xs text-red-500 mt-2">
              After voiding, use <strong>Reissue</strong> to create a fresh invoice the customer can pay.
            </p>
          </div>

          <p className="font-sans text-[10px] tracking-[0.14em] uppercase text-gray-400 mb-1.5">Reason (required, stored in audit trail)</p>
          <textarea
            value={reason}
            onChange={e => setReason(e.target.value)}
            rows={3}
            placeholder="e.g. iKhokha declined the card but the webhook erroneously recorded the payment as paid"
            className="w-full border border-gray-200 px-3 py-2.5 font-sans text-sm focus:outline-none focus:border-red-300 resize-none"
          />

          <div className="border-t border-gray-100 mt-5 pt-5 space-y-3">
            {confirming ? (
              <div className="space-y-2">
                <p className="font-sans text-sm text-red-600 font-semibold">Are you sure? This reversal cannot be undone automatically.</p>
                <div className="flex gap-2">
                  <button
                    onClick={handleVoid}
                    disabled={busy || !reason.trim()}
                    className="flex-1 inline-flex items-center justify-center gap-2 bg-red-500 text-white px-5 py-2.5 font-sans text-sm hover:bg-red-600 transition-colors disabled:opacity-60"
                  >
                    <Ban size={14} /> {busy ? 'Voiding…' : 'Yes, void this invoice'}
                  </button>
                  <button onClick={() => setConfirming(false)} className="px-5 py-2.5 border border-gray-200 font-sans text-sm text-gray-500">
                    Cancel
                  </button>
                </div>
              </div>
            ) : (
              <button
                onClick={() => {
                  if (!reason.trim()) { toast.error('Please enter a reason before voiding.'); return }
                  setConfirming(true)
                }}
                disabled={busy}
                className="w-full inline-flex items-center justify-center gap-2 border border-red-300 px-5 py-2.5 font-sans text-sm text-red-500 hover:bg-red-50 transition-colors disabled:opacity-60"
              >
                <Ban size={14} /> Void invoice
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

export default function AdminInvoicesPage() {
  const [invoices, setInvoices] = useState<InvoiceWithOrder[]>([])
  const [drafts, setDrafts] = useState<InvoiceDraft[]>([])
  const [people, setPeople] = useState<Person[]>([])
  // null = the contact book isn't available (migration not applied yet).
  const [contactBook, setContactBook] = useState<Contact[] | null>(null)
  const [contactsLoading, setContactsLoading] = useState(true)
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('all')
  const [loading, setLoading] = useState(true)
  const [showNew, setShowNew] = useState(false)
  const [editingDraft, setEditingDraft] = useState<InvoiceDraft | undefined>()
  const [editingInvoice, setEditingInvoice] = useState<EditingInvoice | undefined>()
  const [payingInvoice, setPayingInvoice] = useState<Invoice | undefined>()
  const [linkInvoice, setLinkInvoice] = useState<Invoice | undefined>()
  const [voidingInvoice, setVoidingInvoice] = useState<Invoice | undefined>()
  const [sending, setSending] = useState<string | null>(null)
  const [opening, setOpening] = useState<string | null>(null)
  const [reissuing, setReissuing] = useState<string | null>(null)

  async function load() {
    setLoading(true)
    const [inv, drf, prof] = await Promise.all([
      getInvoices(),
      getInvoiceDrafts(),
      (async () => {
        try {
          const { data } = await supabase.from('profiles').select('id, full_name, email, role').order('full_name')
          return Array.isArray(data) ? data as Person[] : []
        } catch { return [] }
      })(),
    ])
    setInvoices(inv); setDrafts(drf); setPeople(prof)
    setLoading(false)
    // Separately, so a large book never holds up the invoice list. Reloaded
    // after every save: issuing an invoice adds its customer to the book.
    getContacts()
      .then(setContactBook)
      .catch(() => setContactBook(null))
      .finally(() => setContactsLoading(false))
  }
  useEffect(() => { load() }, [])

  // Landed here from the mobile quick-action sheet.
  useQuickParam('new', v => { if (v === 'invoice') setShowNew(true) })
  useQuickParam('filter', v => setFilter(v))

  async function handleSend(id: string) {
    setSending(id)
    const { sent, error } = await sendInvoice(id)
    if (sent) toast.success('Invoice emailed to the customer.')
    else toast.error(`Could not email the invoice: ${error || 'unknown error'}`, { duration: 8000 })
    setSending(null)
  }

  async function handleEdit(invoice: Invoice) {
    setOpening(invoice.id)
    try {
      const [lines, order] = await Promise.all([getOrderLines(invoice.order_id), getOrderById(invoice.order_id)])
      setEditingInvoice({ invoice, lines, order })
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not load invoice lines')
    } finally { setOpening(null) }
  }

  async function handleReissue(invoice: Invoice) {
    setReissuing(invoice.id)
    try {
      await reissueInvoice(invoice.id)
      toast.success(`Replacement invoice created. Send the customer their new invoice link.`)
      load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not reissue this invoice')
    } finally { setReissuing(null) }
  }

  async function handleDeleteDraft(id: string) {
    try {
      await deleteInvoiceDraft(id)
      toast.success('Draft deleted.')
      load()
    } catch (e) {
      toast.error(e instanceof Error ? e.message : 'Could not delete draft')
    }
  }

  const contacts = useMemo(
    () => contactBook ?? contactsFromProfiles(people.filter(p => p.role === 'visitor')),
    [contactBook, people])
  const suppliers = useMemo(() => people.filter(p => p.role === 'supplier'), [people])

  const filtered = useMemo(() => invoices.filter(i => {
    const hay = `${i.invoice_number} ${i.order_id} ${i.customer_name ?? ''} ${i.trip_name ?? ''}`.toLowerCase()
    return hay.includes(search.toLowerCase()) && (filter === 'all' || i.status === filter)
  }), [invoices, search, filter])

  const totalBilled = invoices.filter(i => i.status !== 'void').reduce((s, i) => s + Number(i.total), 0)
  const totalCollected = invoices.reduce((s, i) => s + Number(i.amount_paid), 0)
  const totalOutstanding = invoices.filter(i => i.status !== 'void').reduce((s, i) => s + Number(i.balance), 0)

  return (
    <div className="p-4 sm:p-6 lg:p-8">
      <div className="mb-6 lg:mb-8 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
        <div>
          <p className="font-sans text-[10px] tracking-[0.14em] uppercase text-gray-400 mb-1">Order Management</p>
          <h1 className="font-display italic text-2xl sm:text-3xl text-[#000000]">Invoices</h1>
          <p className="font-sans text-sm text-gray-500 mt-1">One invoice per Master Order. Checkout invoices are automatic; raise manual invoices here for phone or custom bookings.</p>
        </div>
        <div className="flex gap-2 shrink-0">
          <button onClick={load} aria-label="Refresh" className="inline-flex items-center justify-center gap-2 border border-gray-200 px-4 py-3 sm:py-2 font-sans text-sm text-gray-600 hover:border-[#2d6a4f] hover:text-[#2d6a4f] transition-colors">
            <RefreshCw size={14} /> <span className="sm:inline">Refresh</span>
          </button>
          <button onClick={() => setShowNew(true)} className="flex-1 sm:flex-none inline-flex items-center justify-center gap-2 bg-[#2d6a4f] text-white px-4 py-3 sm:py-2 font-sans text-sm hover:bg-[#245741] transition-colors">
            <Plus size={14} /> New Invoice
          </button>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-2 sm:gap-4 mb-6 lg:mb-8">
        {[
          { label: 'Total Billed', value: formatMoney(totalBilled) },
          { label: 'Collected', value: formatMoney(totalCollected) },
          { label: 'Outstanding', value: formatMoney(totalOutstanding) },
        ].map(s => (
          <div key={s.label} className="bg-white border border-gray-200 p-3 sm:p-4">
            <div className="hidden sm:flex bg-[#2d6a4f]/8 w-8 h-8 items-center justify-center mb-3"><FileText size={15} className="text-[#2d6a4f]" /></div>
            <p className="font-display italic text-base sm:text-xl text-[#000000] break-words">{loading ? '…' : s.value}</p>
            <p className="font-sans text-[10px] tracking-[0.1em] uppercase text-gray-400 mt-1">{s.label}</p>
          </div>
        ))}
      </div>

      {/* Drafts — not yet issued, so they carry no invoice number and no ledger impact. */}
      {drafts.length > 0 && (
        <div className="bg-white border border-gray-200 mb-8">
          <div className="px-5 py-3 border-b border-gray-100 flex items-center justify-between">
            <p className="font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400">Drafts · not issued</p>
            <p className="font-sans text-[10px] text-gray-400">No invoice number or ledger entry until issued</p>
          </div>
          {/* Phones: one card per draft. The table returns from md up. */}
          <div className="md:hidden divide-y divide-gray-100">
            {drafts.map(d => {
              const value = d.lines.reduce((s, l) => s + (parseFloat(l.unitPrice) || 0) * (parseFloat(l.quantity) || 0), 0)
              return (
                <div key={d.id} className="p-4">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-sans text-sm text-gray-700 truncate">{d.customer_name || 'Unnamed customer'}</p>
                      <p className="font-sans text-xs text-gray-400 truncate">{d.trip_name || '—'} · {d.lines.length} {d.lines.length === 1 ? 'line' : 'lines'}</p>
                      <p className="font-sans text-[11px] text-gray-400 mt-0.5">saved {fmt(d.updated_at)}</p>
                    </div>
                    <p className="font-display italic text-lg text-[#2d6a4f] shrink-0">{formatMoney(value, d.currency)}</p>
                  </div>
                  <div className="flex items-center gap-2 mt-3">
                    <button onClick={() => setEditingDraft(d)} className="flex-1 inline-flex items-center justify-center gap-1.5 border border-gray-200 py-2.5 font-sans text-sm text-[#2d6a4f]">
                      <Pencil size={13} /> Open
                    </button>
                    <button onClick={() => handleDeleteDraft(d.id)} aria-label="Delete draft" className="px-4 py-2.5 border border-gray-200 text-gray-300 hover:text-red-400">
                      <Trash2 size={15} />
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
          <table className="hidden md:table w-full">
            <tbody className="divide-y divide-gray-100">
              {drafts.map(d => {
                const value = d.lines.reduce((s, l) => s + (parseFloat(l.unitPrice) || 0) * (parseFloat(l.quantity) || 0), 0)
                return (
                  <tr key={d.id} className="hover:bg-[#F7F5F2] transition-colors">
                    <td className="px-5 py-3.5 font-sans text-sm text-gray-700">{d.customer_name || 'Unnamed customer'}</td>
                    <td className="px-5 py-3.5 font-sans text-xs text-gray-400">{d.trip_name || '—'}</td>
                    <td className="px-5 py-3.5 font-sans text-xs text-gray-400">{d.lines.length} {d.lines.length === 1 ? 'line' : 'lines'}</td>
                    <td className="px-5 py-3.5 font-display italic text-[#2d6a4f]">{formatMoney(value, d.currency)}</td>
                    <td className="px-5 py-3.5 font-sans text-xs text-gray-400">saved {fmt(d.updated_at)}</td>
                    <td className="px-5 py-3.5">
                      <div className="flex items-center gap-3 justify-end">
                        <button onClick={() => setEditingDraft(d)} className="inline-flex items-center gap-1.5 font-sans text-xs text-[#2d6a4f] hover:underline">
                          <Pencil size={12} /> Open
                        </button>
                        <button onClick={() => handleDeleteDraft(d.id)} className="text-gray-300 hover:text-red-400"><Trash2 size={13} /></button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      <div className="flex flex-col sm:flex-row sm:flex-wrap gap-3 mb-6">
        <div className="flex items-center gap-2 border border-gray-200 bg-white px-3 py-2.5 sm:py-2 flex-1 sm:min-w-[220px]">
          <Search size={14} className="text-gray-400 shrink-0" />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search invoice number, customer or trip…" className="flex-1 min-w-0 font-sans text-base sm:text-sm focus:outline-none" />
        </div>
        {/* Filters scroll sideways on a phone instead of wrapping into three rows. */}
        <div className="-mx-4 px-4 sm:mx-0 sm:px-0 overflow-x-auto">
          <div className="flex w-max border border-gray-200 bg-white">
            {['all', 'unpaid', 'partial', 'paid', 'refunded', 'void'].map(f => (
              <button key={f} onClick={() => setFilter(f)}
                className={`px-4 py-2.5 sm:py-2 font-sans text-xs capitalize whitespace-nowrap transition-colors border-r border-gray-100 last:border-0 ${filter === f ? 'bg-[#2d6a4f] text-white' : 'text-gray-500 hover:bg-[#F7F5F2]'}`}>
                {f}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Phones: a card per invoice with the same four actions. */}
      <div className="md:hidden bg-white border border-gray-200 divide-y divide-gray-100">
        {filtered.map(i => {
          const locked = i.status === 'void' || i.status === 'refunded'
          const paidSome = Number(i.amount_paid) !== 0
          const voidable = (i.status === 'paid' || i.status === 'partial')
          return (
            <div key={i.id} className="p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-sans text-sm font-medium text-black truncate">{i.customer_name || 'Unknown customer'}</p>
                  <p className="font-sans text-xs text-gray-500 truncate">{i.trip_name || '—'}</p>
                  <p className="font-mono text-xs text-gray-400 mt-1">{i.invoice_number} · Issued {fmt(i.issued_at)}</p>
                  <ViewedBadge invoice={i} className="mt-1" />
                </div>
                <div className="shrink-0 text-right">
                  <span className={`font-sans text-[10px] tracking-[0.1em] uppercase px-2.5 py-1 ${STATUS_BADGE[i.status] ?? STATUS_BADGE.unpaid}`}>{i.status}</span>
                  <ScheduleNote invoice={i} className="mt-1.5" />
                  <OverriddenNote invoice={i} className="mt-1" />
                </div>
              </div>

              <div className="flex items-end justify-between gap-3 mt-3">
                <p className="font-display italic text-xl text-[#2d6a4f]">{formatMoney(Number(i.total), i.currency)}</p>
                <p className="font-sans text-xs text-gray-500 text-right">
                  Paid {formatMoney(Number(i.amount_paid), i.currency)}<br />
                  Balance {formatMoney(Number(i.balance), i.currency)}
                </p>
              </div>

              <div className="grid grid-cols-2 gap-2 mt-3">
                <Link href={`/invoices/${i.id}`} className="inline-flex items-center justify-center gap-1.5 border border-gray-200 py-2.5 font-sans text-sm text-[#2d6a4f]">
                  <Printer size={13} /> View
                </Link>
                {i.share_revoked_at ? (
                  <button onClick={() => setLinkInvoice(i)} className="inline-flex items-center justify-center gap-1.5 border border-gray-200 py-2.5 font-sans text-sm text-red-500">
                    <ShieldOff size={13} /> Link revoked
                  </button>
                ) : (
                  <CopyLinkButton
                    invoice={i}
                    className="inline-flex items-center justify-center gap-1.5 border border-gray-200 py-2.5 font-sans text-sm text-[#2d6a4f]"
                  />
                )}
                <button onClick={() => setPayingInvoice(i)} className="inline-flex items-center justify-center gap-1.5 border border-gray-200 py-2.5 font-sans text-sm text-[#2d6a4f]">
                  <Wallet size={13} /> Payments
                </button>
                <button onClick={() => handleSend(i.id)} disabled={sending === i.id}
                  className={`inline-flex items-center justify-center gap-1.5 border border-gray-200 py-2.5 font-sans text-sm ${sending === i.id ? 'text-gray-300' : 'text-[#2d6a4f]'}`}>
                  <Send size={13} /> {sending === i.id ? 'Sending…' : 'Email'}
                </button>
                <button onClick={() => setLinkInvoice(i)} className="inline-flex items-center justify-center gap-1.5 border border-gray-200 py-2.5 font-sans text-sm text-[#2d6a4f]">
                  <KeyRound size={13} /> Manage link
                </button>
                {!locked && (
                  <button onClick={() => handleEdit(i)} disabled={opening === i.id}
                    className={`inline-flex items-center justify-center gap-1.5 border border-gray-200 py-2.5 font-sans text-sm ${opening === i.id ? 'text-gray-300' : 'text-[#2d6a4f]'}`}>
                    <Pencil size={13} /> {opening === i.id ? 'Opening…' : paidSome ? 'Override' : 'Edit'}
                  </button>
                )}
                {voidable && (
                  <button onClick={() => setVoidingInvoice(i)}
                    className="inline-flex items-center justify-center gap-1.5 border border-red-200 py-2.5 font-sans text-sm text-red-500 hover:bg-red-50 transition-colors">
                    <Ban size={13} /> Void
                  </button>
                )}
                {i.status === 'void' && (
                  <button onClick={() => handleReissue(i)} disabled={reissuing === i.id}
                    className={`inline-flex items-center justify-center gap-1.5 border border-gray-200 py-2.5 font-sans text-sm ${reissuing === i.id ? 'text-gray-300' : 'text-[#2d6a4f]'}`}>
                    <RotateCcw size={13} /> {reissuing === i.id ? 'Reissuing…' : 'Reissue'}
                  </button>
                )}
              </div>
            </div>
          )
        })}
        {!loading && filtered.length === 0 && <p className="px-4 py-12 text-center font-sans text-sm text-gray-400">No invoices found.</p>}
        {loading && <p className="px-4 py-12 text-center font-sans text-sm text-gray-400">Loading invoices…</p>}
      </div>

      <div className="hidden md:block bg-white border border-gray-200 overflow-x-auto">
        <table className="w-full min-w-[1220px]">
          <thead><tr className="border-b border-gray-100">
            {['Invoice', 'Customer', 'Trip', 'Issued', 'Subtotal', 'VAT', 'Total', 'Paid', 'Balance', 'Status', 'Opened', ''].map(h =>
              <th key={h} className="text-left px-5 py-3 font-sans text-[10px] tracking-[0.12em] uppercase text-gray-400">{h}</th>)}
          </tr></thead>
          <tbody className="divide-y divide-gray-100">
            {filtered.map(i => {
              // Unpaid invoices are edited; once money is in they are
              // overridden (reason required). Void and refunded ones are done.
              const locked = i.status === 'void' || i.status === 'refunded'
              const paidSome = Number(i.amount_paid) !== 0
              const voidable = (i.status === 'paid' || i.status === 'partial')
              return (
                <tr key={i.id} className="hover:bg-[#F7F5F2] transition-colors">
                  <td className="px-5 py-4 font-mono text-xs text-gray-500">{i.invoice_number}</td>
                  <td className="px-5 py-4 font-sans text-sm text-black max-w-[180px] truncate">{i.customer_name || '—'}</td>
                  <td className="px-5 py-4 font-sans text-sm text-gray-500 max-w-[180px] truncate">{i.trip_name || '—'}</td>
                  <td className="px-5 py-4 font-sans text-xs text-gray-500">{fmt(i.issued_at)}</td>
                  <td className="px-5 py-4 font-sans text-sm">{formatMoney(Number(i.subtotal), i.currency)}</td>
                  <td className="px-5 py-4 font-sans text-sm text-gray-500">{formatMoney(Number(i.tax_amount), i.currency)}</td>
                  <td className="px-5 py-4 font-display italic text-[#2d6a4f]">{formatMoney(Number(i.total), i.currency)}</td>
                  <td className="px-5 py-4 font-sans text-sm text-gray-600">{formatMoney(Number(i.amount_paid), i.currency)}</td>
                  <td className="px-5 py-4 font-sans text-sm text-gray-600">{formatMoney(Number(i.balance), i.currency)}</td>
                  <td className="px-5 py-4">
                    <span className={`font-sans text-[10px] tracking-[0.1em] uppercase px-2.5 py-1 ${STATUS_BADGE[i.status] ?? STATUS_BADGE.unpaid}`}>{i.status}</span>
                    <ScheduleNote invoice={i} className="mt-1.5" />
                    <OverriddenNote invoice={i} className="mt-1" />
                  </td>
                  <td className="px-5 py-4 whitespace-nowrap"><ViewedBadge invoice={i} /></td>
                  <td className="px-5 py-4">
                    <div className="flex items-center gap-3 justify-end">
                      <Link href={`/invoices/${i.id}`} className="inline-flex items-center gap-1.5 font-sans text-xs text-[#2d6a4f] hover:underline">
                        <Printer size={12} /> View
                      </Link>
                      {!i.share_revoked_at && (
                        <CopyLinkButton
                          invoice={i}
                          className="inline-flex items-center gap-1.5 font-sans text-xs text-[#2d6a4f] hover:underline"
                        />
                      )}
                      <button
                        onClick={() => setLinkInvoice(i)}
                        title="Share link: copy, revoke or re-issue"
                        className={`inline-flex items-center gap-1.5 font-sans text-xs hover:underline ${
                          i.share_revoked_at ? 'text-red-500' : 'text-[#2d6a4f]'}`}
                      >
                        {i.share_revoked_at ? <><ShieldOff size={12} /> Revoked</> : <><KeyRound size={12} /> Link</>}
                      </button>
                      <button onClick={() => setPayingInvoice(i)} className="inline-flex items-center gap-1.5 font-sans text-xs text-[#2d6a4f] hover:underline">
                        <Wallet size={12} /> Payments
                      </button>
                      {!locked && (
                        <button onClick={() => handleEdit(i)} disabled={opening === i.id}
                          className={`inline-flex items-center gap-1.5 font-sans text-xs ${opening === i.id ? 'text-gray-300' : 'text-[#2d6a4f] hover:underline'}`}>
                          <Pencil size={12} /> {opening === i.id ? 'Opening…' : paidSome ? 'Override' : 'Edit'}
                        </button>
                      )}
                      <button onClick={() => handleSend(i.id)} disabled={sending === i.id}
                        className={`inline-flex items-center gap-1.5 font-sans text-xs ${sending === i.id ? 'text-gray-300 cursor-not-allowed' : 'text-[#2d6a4f] hover:underline'}`}>
                        <Send size={12} /> {sending === i.id ? 'Sending…' : 'Email'}
                      </button>
                      {voidable && (
                        <button
                          onClick={() => setVoidingInvoice(i)}
                          title="Void this invoice, reversing erroneous payments and resetting balances"
                          className="inline-flex items-center gap-1.5 font-sans text-xs text-red-400 hover:text-red-600 hover:underline"
                        >
                          <Ban size={12} /> Void
                        </button>
                      )}
                      {i.status === 'void' && (
                        <button
                          onClick={() => handleReissue(i)}
                          disabled={reissuing === i.id}
                          title="Create a replacement invoice on the same order"
                          className={`inline-flex items-center gap-1.5 font-sans text-xs ${reissuing === i.id ? 'text-gray-300 cursor-not-allowed' : 'text-[#2d6a4f] hover:underline'}`}
                        >
                          <RotateCcw size={12} /> {reissuing === i.id ? 'Reissuing…' : 'Reissue'}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              )
            })}
            {!loading && filtered.length === 0 && <tr><td colSpan={12} className="px-5 py-12 text-center font-sans text-sm text-gray-400">No invoices found.</td></tr>}
            {loading && <tr><td colSpan={12} className="px-5 py-12 text-center font-sans text-sm text-gray-400">Loading invoices…</td></tr>}
          </tbody>
        </table>
      </div>

      {(showNew || editingDraft || editingInvoice) && (
        <InvoiceModal
          contacts={contacts}
          contactsLoading={contactsLoading}
          suppliers={suppliers}
          draft={editingDraft}
          editing={editingInvoice}
          onClose={() => { setShowNew(false); setEditingDraft(undefined); setEditingInvoice(undefined) }}
          onDone={load}
        />
      )}

      {linkInvoice && (
        <LinkModal
          invoice={linkInvoice}
          onClose={() => setLinkInvoice(undefined)}
          onDone={load}
        />
      )}

      {payingInvoice && (
        <PaymentsModal
          invoice={payingInvoice}
          onClose={() => setPayingInvoice(undefined)}
          onDone={load}
        />
      )}

      {voidingInvoice && (
        <VoidModal
          invoice={voidingInvoice}
          onClose={() => setVoidingInvoice(undefined)}
          onDone={load}
        />
      )}
    </div>
  )
}
