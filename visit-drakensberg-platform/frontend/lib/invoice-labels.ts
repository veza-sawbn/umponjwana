import type { Invoice } from './invoices'

// Labels for the customer's invoice document. Kept free of the Supabase
// client so the server-side PDF renderer can use them too.

/**
 * Whether the customer's copy should say it is amended: the invoice was
 * changed after it had taken payment (vd_override_invoice). A void invoice
 * says it is void instead.
 */
export function isAmendedInvoice(invoice: Pick<Invoice, 'overridden_at' | 'status'>): boolean {
  return !!invoice.overridden_at && invoice.status !== 'void'
}

/** The document's heading: Tax Invoice, Amended Tax Invoice, or Void Invoice. */
export function invoiceDocumentTitle(invoice: Pick<Invoice, 'overridden_at' | 'status'>): string {
  if (invoice.status === 'void') return 'Void Invoice'
  return isAmendedInvoice(invoice) ? 'Amended Tax Invoice' : 'Tax Invoice'
}
