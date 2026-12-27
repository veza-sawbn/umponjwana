import { beforeEach, describe, expect, it, vi } from 'vitest'

const sendMail = vi.hoisted(() => vi.fn())
vi.mock('../lib/mailer', () => ({ sendMail }))

import { buildStayEmail, isStale, saDeadline, sendDecisionEmail, type StayEmailBooking } from '../lib/stay-request-emails'
import { loginReturnPath } from '../lib/safe-redirect'

const ORIGIN = 'https://example.test'
const NOW = Date.parse('2026-12-27T10:00:00Z')
const booking: StayEmailBooking = {
  id: 'bk-1', reference: 'DBK-TEST-KZN', status: 'pending', holdExpiresAt: '2026-12-28T00:19:00Z',
  propertyTitle: 'Test <Lodge>', checkIn: '2027-08-08', checkOut: '2027-08-11', guests: 5, total: 12500,
}

describe('stay emails', () => {
  it('gives the deadline on a South African clock', () => {
    expect(saDeadline('2026-12-28T00:19:00Z')).toMatch(/28 December.*02:19 \(SA time\)/)
  })

  it('asks for payment, with amount, deadline and a link to this booking', () => {
    for (const kind of ['approved', 'payment_reminder'] as const) {
      const { html } = buildStayEmail(kind, booking, 'Anele', ORIGIN)
      expect(html).toContain(`${ORIGIN}/checkout/success?id=bk-1`)
      expect(html).toContain('02:19 (SA time)')
      expect(html).toMatch(/Pay R\s12/)
      expect(html).toContain('Test &lt;Lodge&gt;')
      expect(html).not.toContain('Test <Lodge>')
    }
  })

  it('never offers payment when the stay is off', () => {
    for (const kind of ['declined', 'request_expired', 'payment_expired'] as const) {
      expect(buildStayEmail(kind, booking, null, ORIGIN).html).not.toContain('/checkout/success')
    }
  })

  it('drops emails overtaken by events', () => {
    expect(isStale('approved', booking, NOW)).toBe(false)
    expect(isStale('payment_reminder', { ...booking, status: 'confirmed' }, NOW)).toBe(true)
    expect(isStale('approved', { ...booking, holdExpiresAt: '2026-12-27T09:00:00Z' }, NOW)).toBe(true)
    expect(isStale('payment_expired', { ...booking, status: 'cancelled' }, NOW)).toBe(false)
  })
})

describe('sendDecisionEmail', () => {
  function fakeAdmin(claim: { data: unknown; error: { message: string } | null }) {
    const updates: Record<string, unknown>[] = []
    const rows: Record<string, unknown> = {
      vd_bookings: {
        id: 'bk-1', reference: 'DBK-TEST-KZN', user_id: 'u1', status: 'declined', hold_expires_at: null,
        value: { stay: { title: 'Lodge' }, customerEmail: 'typed@example.test' },
      },
      profiles: { email: 'account@example.test', full_name: 'Anele' },
    }
    const admin = {
      rpc: async () => claim,
      from: (table: string) => ({
        select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: rows[table], error: null }) }) }),
        update: (u: Record<string, unknown>) => {
          updates.push(u)
          return { eq: () => ({ eq: async () => ({ error: null }) }) }
        },
      }),
    }
    return { admin: admin as any, updates }
  }
  beforeEach(() => {
    sendMail.mockReset().mockResolvedValue({ sent: true, error: null })
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('mails the account address and records it', async () => {
    const { admin, updates } = fakeAdmin({ data: [{}], error: null })
    expect(await sendDecisionEmail(admin, 'bk-1', 'declined', ORIGIN)).toBe(true)
    expect(sendMail.mock.calls[0][0].to).toBe('account@example.test')
    expect(updates[0].sent_at).toBeTruthy()
  })

  it('still mails the guest when the queue does not exist yet', async () => {
    const { admin, updates } = fakeAdmin({ data: null, error: { message: 'no function' } })
    expect(await sendDecisionEmail(admin, 'bk-1', 'declined', ORIGIN)).toBe(true)
    expect(updates).toHaveLength(0)
  })

  it('reports a failed send and leaves it to be retried', async () => {
    sendMail.mockResolvedValue({ sent: false, error: 'smtp down' })
    const { admin, updates } = fakeAdmin({ data: [{}], error: null })
    expect(await sendDecisionEmail(admin, 'bk-1', 'declined', ORIGIN)).toBe(false)
    expect(updates[0]).toEqual({ sent_at: null, skipped_at: null, last_error: 'smtp down' })
  })
})

describe('loginReturnPath', () => {
  it('keeps the booking id through sign-in', () => {
    expect(loginReturnPath('/checkout/success', '?id=bk-1')).toBe('/checkout/success?id=bk-1')
  })
  it('falls back to the page alone when the query is not safe to carry', () => {
    expect(loginReturnPath('/account', '?q=a%20b')).toBe('/account')
  })
})
