// ============================================================================
// printUtils.ts — Isolated <iframe> Direct Print + Invoice HTML Builder
// ----------------------------------------------------------------------------
// Exports:
//   - PrintFormat type ('half-a4' | 'a4' | 'thermal-80mm')
//   - PRINT_FORMAT_LABELS — UI labels for the Settings selector
//   - buildPrintCss(format) — standalone CSS string for the iframe
//   - buildInvoiceHtml(sale, items, customer, format) — full invoice HTML string
//   - printInvoiceInIframe(html, css, onDone) — hidden iframe direct print
//
// The iframe approach isolates the print CSS from the main app's globals.css,
// ensuring clean rendering in both browser print preview AND Chrome
// --kiosk-printing silent 1-click counter printing.
// ============================================================================

import { formatINR, formatNumber, formatDate, amountToWords } from '@/lib/utils/format'
import type { Sale, SaleItem, Customer } from '@/lib/db/dexie'

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

export type PrintFormat = 'half-a4' | 'a4' | 'thermal-80mm'

export const PRINT_FORMAT_LABELS: Record<PrintFormat, string> = {
  'half-a4': 'Half-A4 Landscape (210×148mm)',
  'a4': 'Full A4 Portrait (210×297mm)',
  'thermal-80mm': 'Thermal Roll 80mm',
}

// ----------------------------------------------------------------------------
// Store branding (mirrors the hardcoded constants in SalesBill.tsx)
// ----------------------------------------------------------------------------

const STORE_NAME = 'MATRI ENTERPRISE'
const STORE_SUBTITLE = 'Distributor Of : Too Yumn / Trsna Water / Manpasand'
const STORE_ADDRESS = '51, ELACHI CHAKRABORTYPARA ROAD, KOLKATA-700 151'
const STORE_GSTIN = '19DSFPM8845F1Z8'
const STORE_MOBILE = '8777746395 / 9874532121'
const BANK_NAME = 'Bandhan Bank, Rajpur Branch'
const BANK_AC_NAME = 'MATRI ENTERPRISE'
const BANK_AC_NO = '20100077079708'
const BANK_IFSC = 'BDBL0001028'

// ----------------------------------------------------------------------------
// buildPrintCss — standalone CSS for the iframe (includes @page + layout)
// ----------------------------------------------------------------------------

export function buildPrintCss(format: PrintFormat): string {
  if (format === 'thermal-80mm') {
    return `
@page { size: 80mm auto; margin: 2mm; }
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: 'Courier New', monospace; font-size: 11px; color: #000; width: 76mm; }
.invoice { width: 100%; padding: 1mm; }
.center { text-align: center; }
.bold { font-weight: bold; }
.mt1 { margin-top: 1mm; } .mt2 { margin-top: 2mm; } .mb1 { margin-bottom: 1mm; }
.row { display: flex; justify-content: space-between; }
table { width: 100%; border-collapse: collapse; margin-top: 2mm; }
th, td { text-align: left; padding: 0.5mm 0; font-size: 10px; }
th { border-bottom: 1px dashed #000; font-weight: bold; }
.right { text-align: right; }
.dashed { border-top: 1px dashed #000; margin-top: 1mm; padding-top: 1mm; }
    `
  }

  // half-a4 and a4 share the same tax invoice layout, different @page
  const pageSize = format === 'half-a4'
    ? '@page { size: A5 landscape; margin: 4mm; }'
    : '@page { size: A4 portrait; margin: 8mm; }'

  return `
${pageSize}
* { margin: 0; padding: 0; box-sizing: border-box; }
body { font-family: Arial, Helvetica, sans-serif; font-size: 9px; color: #000; }
.invoice { width: 100%; padding: 2mm; }
.center { text-align: center; }
.bold { font-weight: bold; }
.uppercase { text-transform: uppercase; }
.mt1 { margin-top: 1mm; } .mt05 { margin-top: 0.5mm; }
.memo-row { display: flex; justify-content: space-between; align-items: flex-start; width: 100%; }
.memo-grid-2 { display: grid; grid-template-columns: 1fr 1fr; width: 100%; }
.border-2 { border: 2px solid #000; }
.border-r-2 { border-right: 2px solid #000; }
.border-t-2 { border-top: 2px solid #000; }
.p1 { padding: 1mm; }
.pr1 { padding-right: 1mm; }
.r { text-align: right; }
.text-9 { font-size: 9px; } .text-10 { font-size: 10px; } .text-11 { font-size: 11px; }
.text-xl { font-size: 18px; font-weight: 900; }
.bg-gray { background-color: #f0f0f0; }
.subtitle-box { border: 2px solid #000; padding: 0.5mm 2mm; font-size: 9px; font-weight: bold; }
table { width: 100%; border-collapse: collapse; }
th, td { border: 0.5pt solid #000; padding: 1pt 2pt; font-size: 8.5px; }
th { font-weight: bold; text-transform: uppercase; }
.totals-table { width: 40%; border-collapse: collapse; }
.totals-table td { border: 0.5pt solid #000; padding: 1pt 2pt; font-size: 10px; }
.grand-total-row { border: 2px solid #000; background-color: #f0f0f0; font-size: 11px; font-weight: 900; }
.footer { margin-top: 1mm; padding-top: 1mm; border-top: 2px solid #000; font-size: 8px; }
  `
}

// ----------------------------------------------------------------------------
// buildInvoiceHtml — renders the full invoice as a standalone HTML string
// ----------------------------------------------------------------------------

export function buildInvoiceHtml(
  sale: Sale,
  items: SaleItem[],
  customer: Customer | undefined,
  format: PrintFormat
): string {
  const partyName = customer?.name ?? sale.customer_name
  const partyAddress = customer?.route_area || ''
  const partyGstin = customer?.gstin || ''

  if (format === 'thermal-80mm') {
    return buildThermalHtml(sale, items, partyName, partyAddress, partyGstin)
  }

  return buildTaxInvoiceHtml(sale, items, partyName, partyAddress, partyGstin)
}

// ----------------------------------------------------------------------------
// Tax Invoice layout (half-a4 + a4) — bordered GST tax invoice
// ----------------------------------------------------------------------------

function buildTaxInvoiceHtml(
  sale: Sale,
  items: SaleItem[],
  partyName: string,
  partyAddress: string,
  partyGstin: string
): string {
  const anyGstApplied = items.some((it) => it.gst_percent > 0)
  const gstPercent = items[0]?.gst_percent ?? 0
  const gstHalfPct = gstPercent / 2

  // Item rows — ALL interpolated values are escaped to prevent XSS / broken
  // HTML when product names or HSN codes contain special characters.
  const itemRows = items.map((it) => `
    <tr>
      <td style="width:40%;">${escapeHtml(it.product_name)}</td>
      <td style="width:12%;text-align:center;">${escapeHtml(it.hsn_code)}</td>
      <td style="width:12%;text-align:right;">${formatNumber(it.quantity_pcs, 0)}</td>
      <td style="width:15%;text-align:right;">${formatINR(it.rate)}</td>
      <td style="width:21%;text-align:right;font-weight:500;">${formatINR(it.taxable_amount)}</td>
    </tr>
  `).join('')

  // Fill empty rows (min 5)
  const fillCount = Math.max(0, 5 - items.length)
  const emptyRows = Array.from({ length: fillCount }, () => `
    <tr>
      <td>&nbsp;</td><td>&nbsp;</td><td></td><td></td><td></td>
    </tr>
  `).join('')

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body>
<div class="invoice">

  <!-- 1. HEADER -->
  <div class="center">
    <div class="memo-row text-10 bold uppercase">
      <span>TAX INVOICE</span>
      <span>Date : ${escapeHtml(formatDate(sale.date))}</span>
    </div>
    <div class="mt05 text-xl uppercase">${escapeHtml(STORE_NAME)}</div>
    <div class="mt1"><span class="subtitle-box">${escapeHtml(STORE_SUBTITLE)}</span></div>
    <div class="mt1 text-9">${escapeHtml(STORE_ADDRESS)}</div>
    <div class="memo-row mt05 text-9" style="justify-content:center;">
      <span><strong>GSTIN:</strong> ${escapeHtml(STORE_GSTIN)}</span>
      <span style="margin:0 4mm;">·</span>
      <span><strong>Mobile:</strong> ${escapeHtml(STORE_MOBILE)}</span>
    </div>
  </div>

  <!-- 2. PARTY + INVOICE DETAILS -->
  <div class="memo-grid-2 mt1 border-2 text-10">
    <div class="border-r-2 p1">
      <div><strong>Party Name :</strong> ${escapeHtml(partyName)}</div>
      <div><strong>Address :</strong> ${escapeHtml(partyAddress) || '—'}</div>
      <div><strong>Party GST No. :</strong> ${escapeHtml(partyGstin) || '—'}</div>
    </div>
    <div class="p1 r">
      <div><strong>Invoice No. :</strong> <strong>${escapeHtml(sale.invoice_no)}</strong></div>
      <div><strong>Invoice Date :</strong> ${escapeHtml(formatDate(sale.date))}</div>
    </div>
  </div>

  <!-- 3. ITEM TABLE -->
  <table class="mt1">
    <thead>
      <tr class="bg-gray bold uppercase">
        <th style="width:40%;text-align:left;">DESCRIPTION OF GOODS</th>
        <th style="width:12%;text-align:center;">HSN Code</th>
        <th style="width:12%;text-align:right;">Qnty.</th>
        <th style="width:15%;text-align:right;">Rate</th>
        <th style="width:21%;text-align:right;">AMOUNT</th>
      </tr>
    </thead>
    <tbody>
      ${itemRows}
      ${emptyRows}
    </tbody>
  </table>

  <!-- 4. CALCULATION + RUPEES IN WORDS -->
  <div class="memo-row mt1 text-10">
    <div class="pr1" style="flex:1;">
      <strong>Rupees in words:</strong> <em>${escapeHtml(amountToWords(sale.total_amount))}</em>
    </div>
    <table class="totals-table">
      <tr><td class="bold">Total Amount</td><td class="r">${formatINR(sale.subtotal)}</td></tr>
      <tr><td class="bold">Add : CGST ${formatNumber(gstHalfPct, 2)}%</td><td class="r">${anyGstApplied ? formatINR(sale.cgst) : '—'}</td></tr>
      <tr><td class="bold">Add : SGST ${formatNumber(gstHalfPct, 2)}%</td><td class="r">${anyGstApplied ? formatINR(sale.sgst) : '—'}</td></tr>
      <tr class="grand-total-row"><td>Grand Total</td><td class="r">${formatINR(sale.total_amount)}</td></tr>
    </table>
  </div>

  <!-- 5. FOOTER -->
  <div class="memo-grid-2 footer">
    <div>
      <div class="bold uppercase">Bank Details:</div>
      <div>Bank Name &amp; Branch : ${escapeHtml(BANK_NAME)}</div>
      <div>A/c Name : ${escapeHtml(BANK_AC_NAME)}, A/c No. : ${escapeHtml(BANK_AC_NO)}</div>
      <div>IFSC Code : ${escapeHtml(BANK_IFSC)}</div>
    </div>
    <div class="r">
      <div class="bold">For, ${escapeHtml(STORE_NAME)}</div>
      <div style="margin-top:8mm;font-size:8px;">Authorised Signatory</div>
    </div>
  </div>

</div>
</body>
</html>`
}

// ----------------------------------------------------------------------------
// Thermal 80mm receipt layout — compact single-column
// ----------------------------------------------------------------------------

function buildThermalHtml(
  sale: Sale,
  items: SaleItem[],
  partyName: string,
  partyAddress: string,
  partyGstin: string
): string {
  const itemRows = items.map((it) => `
    <tr>
      <td>${escapeHtml(it.product_name)}</td>
      <td class="right">${formatNumber(it.quantity_pcs, 0)}</td>
      <td class="right">${formatINR(it.total)}</td>
    </tr>
  `).join('')

  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"></head>
<body>
<div class="invoice">

  <div class="center bold" style="font-size:14px;">${escapeHtml(STORE_NAME)}</div>
  <div class="center" style="font-size:9px;">${escapeHtml(STORE_SUBTITLE)}</div>
  <div class="center mt1" style="font-size:9px;">${escapeHtml(STORE_ADDRESS)}</div>
  <div class="center" style="font-size:9px;">GSTIN: ${escapeHtml(STORE_GSTIN)} · ${escapeHtml(STORE_MOBILE)}</div>

  <div class="dashed"></div>
  <div class="bold center" style="font-size:12px;">TAX INVOICE</div>

  <div class="mt1">
    <div class="row"><span>Bill No:</span><span class="bold">${escapeHtml(sale.invoice_no)}</span></div>
    <div class="row"><span>Date:</span><span>${escapeHtml(formatDate(sale.date))}</span></div>
    <div class="row"><span>Party:</span><span>${escapeHtml(partyName)}</span></div>
    ${partyGstin ? `<div class="row"><span>GSTIN:</span><span>${escapeHtml(partyGstin)}</span></div>` : ''}
  </div>

  <div class="dashed"></div>
  <table>
    <thead>
      <tr><th>Item</th><th class="right">Qty</th><th class="right">Amt</th></tr>
    </thead>
    <tbody>${itemRows}</tbody>
  </table>

  <div class="dashed"></div>
  <div class="row bold"><span>Subtotal:</span><span>${formatINR(sale.subtotal)}</span></div>
  ${sale.cgst > 0 ? `<div class="row"><span>CGST:</span><span>${formatINR(sale.cgst)}</span></div>` : ''}
  ${sale.sgst > 0 ? `<div class="row"><span>SGST:</span><span>${formatINR(sale.sgst)}</span></div>` : ''}
  <div class="row bold" style="font-size:13px;"><span>TOTAL:</span><span>${formatINR(sale.total_amount)}</span></div>

  <div class="dashed"></div>
  <div style="font-size:9px;">In Words: ${escapeHtml(amountToWords(sale.total_amount))}</div>
  <div class="center mt2" style="font-size:9px;">For ${escapeHtml(STORE_NAME)}</div>
  <div class="center" style="font-size:8px;margin-top:6mm;">Authorised Signatory</div>
  <div class="center mt2" style="font-size:8px;">*** Thank You ***</div>

</div>
</body>
</html>`
}

// ----------------------------------------------------------------------------
// printInvoiceInIframe — hidden iframe direct print
// ----------------------------------------------------------------------------
// Idempotent cleanup: the `afterprint` event and the 10s fallback timeout
// can both fire (especially on Chrome where afterprint fires reliably but
// the timeout still races it). A boolean guard ensures cleanup + onDone
// only run once, preventing double-removal of the iframe and double-triggering
// of the caller's onDone callback.
// ----------------------------------------------------------------------------

export function printInvoiceInIframe(
  html: string,
  css: string,
  onDone?: () => void
): void {
  // Create a hidden iframe
  const iframe = document.createElement('iframe')
  iframe.style.position = 'fixed'
  iframe.style.width = '0'
  iframe.style.height = '0'
  iframe.style.border = '0'
  iframe.style.left = '-9999px'
  document.body.appendChild(iframe)

  // ---- Idempotent cleanup guard ----
  // `cleaned` ensures the iframe is removed + onDone is called exactly once,
  // even if both `afterprint` and the fallback timeout fire.
  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    try {
      document.body.removeChild(iframe)
    } catch {
      // already removed
    }
    onDone?.()
  }

  // Wait for the iframe to load, then write content + print
  iframe.onload = () => {
    const doc = iframe.contentDocument
    if (!doc) {
      cleanup()
      return
    }

    // Write the full HTML document into the iframe
    doc.open()
    doc.write(`<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<style>${css}</style>
</head>
<body>
${html.replace(/<!DOCTYPE html>[\s\S]*?<body>/, '').replace(/<\/body>[\s\S]*?<\/html>/, '')}
</body>
</html>`)
    doc.close()

    // Wait for layout + fonts to settle before printing
    const triggerPrint = () => {
      try {
        iframe.contentWindow?.focus()
        iframe.contentWindow?.print()
      } catch (e) {
        console.error('[printUtils] print() failed:', e)
        cleanup()
      }
    }

    // Use requestAnimationFrame x2 to ensure layout is settled
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        // Small additional delay for font rendering
        setTimeout(triggerPrint, 100)
      })
    })

    // Cleanup on afterprint event — guarded by `cleaned` so the fallback
    // timeout below can't double-fire.
    iframe.contentWindow?.addEventListener('afterprint', () => {
      setTimeout(cleanup, 200)
    })

    // Fallback cleanup after 10s in case afterprint doesn't fire — guarded
    // by `cleaned` so a late afterprint can't double-remove.
    setTimeout(cleanup, 10000)
  }

  // Trigger the onload by setting src (empty doc loads immediately)
  iframe.src = 'about:blank'
}

// ----------------------------------------------------------------------------
// Helper: escape HTML special characters
// ----------------------------------------------------------------------------
// Escapes &, <, >, ", and ' so that customer names / addresses / GSTINs /
// invoice numbers / item descriptions containing these characters don't
// break the HTML structure or introduce XSS. Used in buildTaxInvoiceHtml,
// buildThermalHtml, and buildInvoiceHtml (via the two layout builders).
// ----------------------------------------------------------------------------

export function escapeHtml(text: unknown): string {
  if (text == null) return ''
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
