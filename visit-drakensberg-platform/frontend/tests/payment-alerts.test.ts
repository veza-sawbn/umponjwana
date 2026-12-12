import { describe, it, expect } from 'vitest'
import { paymentNotifyRecipients, DEFAULT_PAYMENT_NOTIFY_EMAIL } from '../lib/payment-alerts'

describe('paymentNotifyRecipients', () => {
  it('defaults to the office inbox', () => {
    expect(DEFAULT_PAYMENT_NOTIFY_EMAIL).toBe('info@visitdrakensberg.com')
    expect(paymentNotifyRecipients(undefined)).toEqual(['info@visitdrakensberg.com'])
    expect(paymentNotifyRecipients('  ')).toEqual(['info@visitdrakensberg.com'])
  })
  it('accepts an override list', () => {
    expect(paymentNotifyRecipients('a@x.com, b@y.com')).toEqual(['a@x.com', 'b@y.com'])
  })
  it('can be turned off', () => {
    expect(paymentNotifyRecipients('off')).toEqual([])
  })
})
