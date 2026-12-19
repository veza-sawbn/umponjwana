import { describe, expect, it } from 'vitest'
import { invoiceDocumentTitle, isAmendedInvoice } from '@/lib/invoice-labels'

describe('invoice document labels', () => {
  it('is a plain tax invoice until it is overridden', () => {
    expect(invoiceDocumentTitle({ status: 'partial', overridden_at: null })).toBe('Tax Invoice')
    expect(isAmendedInvoice({ status: 'unpaid' })).toBe(false)
  })

  it('says amended once it has been overridden', () => {
    const inv = { status: 'partial', overridden_at: '2026-12-19T10:00:00Z' }
    expect(isAmendedInvoice(inv)).toBe(true)
    expect(invoiceDocumentTitle(inv)).toBe('Amended Tax Invoice')
  })

  it('says void, not amended, once voided', () => {
    const inv = { status: 'void', overridden_at: '2026-12-19T10:00:00Z' }
    expect(isAmendedInvoice(inv)).toBe(false)
    expect(invoiceDocumentTitle(inv)).toBe('Void Invoice')
  })
})
