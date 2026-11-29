// ============================================================================
// downloadPdf.ts — Download Invoice as PDF via isolated <iframe>
// ----------------------------------------------------------------------------
// The browser's print dialog always lets the user pick "Save as PDF" as the
// destination. We set document.title to the desired filename so the PDF
// auto-names correctly, then trigger the print dialog in an isolated iframe.
//
// This is the standard approach used by Vyapar/Tally — true programmatic PDF
// generation without a headless browser is not possible client-side.
// ============================================================================

import { printInvoiceInIframe } from './printUtils'

/**
 * Open the browser's print dialog (via an isolated iframe) with the filename
 * pre-filled so the user can pick "Save as PDF" and get a correctly-named file.
 *
 * @param html — the invoice HTML string (from buildInvoiceHtml)
 * @param css — the print CSS string (from buildPrintCss)
 * @param filename — desired filename (without .pdf extension)
 */
export function downloadInvoicePdf(
  html: string,
  css: string,
  filename: string
): void {
  const originalTitle = document.title
  document.title = filename

  printInvoiceInIframe(html, css, () => {
    // Restore the original title after the print dialog closes
    setTimeout(() => {
      document.title = originalTitle
    }, 300)
  })
}
