'use client'

import { useState, useMemo, useEffect } from 'react'
import { useCustomers, useSales, useCollections, useSalesReturns, useDues } from '@/lib/hooks/use-erp'
import { formatINR, formatDate, todayISO, downloadCSV } from '@/lib/utils/format'
import { SaleService } from '@/lib/services/repository'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useToast } from '@/hooks/use-toast'
import { Printer, Download, X } from 'lucide-react'

interface PartyKhataProps {
  customerId: number
  onClose: () => void
}

interface LedgerRow {
  date: string
  description: string
  reference: string
  debit: number
  credit: number
  balance: number
}

export function PartyKhataModal({ customerId, onClose }: PartyKhataProps) {
  const customers = useCustomers()
  const sales = useSales()
  const collections = useCollections()
  const returns = useSalesReturns()
  const dues = useDues()
  const { toast } = useToast()

  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState(todayISO())

  const customer = (customers ?? []).find((c) => String(c.id) === String(customerId))
  const due = (dues ?? []).find((d) => String(d.customer.id) === String(customerId))

  // ---- Build chronological ledger rows ----
  const ledgerRows = useMemo(() => {
    if (!customer) return []

    const rows: Array<{ date: string; description: string; reference: string; debit: number; credit: number }> = []

    // Opening balance
    if (customer.opening_balance > 0) {
      rows.push({
        date: '',
        description: 'Opening Balance (Previous Due)',
        reference: 'OPENING',
        debit: customer.opening_balance,
        credit: 0,
      })
    }

    // Sales invoices (debit)
    for (const s of sales ?? []) {
      if (s.is_deleted) continue
      if (String(s.customer_id) !== String(customerId)) continue
      if (fromDate && s.date < fromDate) continue
      if (toDate && s.date > toDate) continue
      rows.push({
        date: s.date,
        description: `Sale Invoice ${s.payment_mode}`,
        reference: s.invoice_no,
        debit: s.total_amount,
        credit: 0,
      })
    }

    // Collections (credit)
    for (const c of collections ?? []) {
      if (String(c.customer_id) !== String(customerId)) continue
      if (fromDate && c.date < fromDate) continue
      if (toDate && c.date > toDate) continue
      rows.push({
        date: c.date,
        description: `Payment Received (${c.payment_mode})`,
        reference: c.bill_allocations?.length ? c.bill_allocations.map((a) => a.invoice_no).join(', ') : 'Lump-sum',
        debit: 0,
        credit: c.amount,
      })
    }

    // Sales returns / damage claims (credit)
    for (const r of returns ?? []) {
      if (String(r.customer_id) !== String(customerId)) continue
      if (fromDate && r.date < fromDate) continue
      if (toDate && r.date > toDate) continue
      rows.push({
        date: r.date,
        description: r.return_type === 'damage' ? 'Damage Claim (CN)' : 'Sales Return (SR)',
        reference: r.return_no,
        debit: 0,
        credit: r.total_amount,
      })
    }

    // Sort by date asc
    rows.sort((a, b) => {
      const da = a.date || ''
      const db = b.date || ''
      if (da !== db) return da.localeCompare(db)
      return 0
    })

    // Calculate running balance
    let balance = 0
    const withBalance: LedgerRow[] = rows.map((r) => {
      balance += r.debit - r.credit
      return { ...r, balance }
    })

    return withBalance
  }, [customer, sales, collections, returns, customerId, fromDate, toDate])

  // ---- Summary ----
  const summary = useMemo(() => {
    const totalBilled = ledgerRows.reduce((s, r) => s + r.debit, 0)
    const totalPaid = ledgerRows.reduce((s, r) => s + r.credit, 0)
    const netClosing = totalBilled - totalPaid
    return { totalBilled, totalPaid, totalClaims: ledgerRows.filter((r) => r.description.includes('Return') || r.description.includes('Damage')).reduce((s, r) => s + r.credit, 0), netClosing }
  }, [ledgerRows])

  // ---- Print ----
  const handlePrint = () => {
    const html = buildKhataHtml(customer, ledgerRows, summary, fromDate, toDate)
    const iframe = document.createElement('iframe')
    iframe.style.position = 'fixed'
    iframe.style.width = '0'
    iframe.style.height = '0'
    iframe.style.border = '0'
    iframe.style.left = '-9999px'
    document.body.appendChild(iframe)
    iframe.onload = () => {
      const doc = iframe.contentDocument
      if (!doc) return
      doc.open()
      doc.write(html)
      doc.close()
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setTimeout(() => {
            iframe.contentWindow?.focus()
            iframe.contentWindow?.print()
          }, 100)
        })
      })
      iframe.contentWindow?.addEventListener('afterprint', () => {
        setTimeout(() => { try { document.body.removeChild(iframe) } catch { /* */ } }, 200)
      })
      setTimeout(() => { try { document.body.removeChild(iframe) } catch { /* */ } }, 10000)
    }
    iframe.src = 'about:blank'
  }

  const handleExportCsv = () => {
    downloadCSV(`khata-${customer?.name ?? customerId}-${todayISO()}`, [
      ['Date', 'Description', 'Reference', 'Debit', 'Credit', 'Balance'],
      ...ledgerRows.map((r) => [r.date, r.description, r.reference, r.debit.toFixed(2), r.credit.toFixed(2), r.balance.toFixed(2)] as (string)[]),
      ['', '', '', '', '', ''],
      ['SUMMARY', '', '', '', '', ''],
      ['Total Billed', '', '', summary.totalBilled.toFixed(2), '', ''],
      ['Total Paid', '', '', '', summary.totalPaid.toFixed(2), ''],
      ['Total Claims', '', '', '', summary.totalClaims.toFixed(2), ''],
      ['Net Closing Due', '', '', '', '', summary.netClosing.toFixed(2)],
    ] as (string | number)[][])
    toast({ title: 'CSV downloaded' })
  }

  return (
    <Dialog open={true} onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            Party Khata — {customer?.name ?? 'Unknown'}
          </DialogTitle>
        </DialogHeader>

        {/* ---- Date filters ---- */}
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <Label className="mb-1 block text-xs">From Date</Label>
            <Input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="w-40" />
          </div>
          <div>
            <Label className="mb-1 block text-xs">To Date</Label>
            <Input type="date" value={toDate} onChange={(e) => setToDate(e.target.value)} className="w-40" />
          </div>
          <Button variant="outline" size="sm" onClick={handleExportCsv}>
            <Download className="mr-1 h-3.5 w-3.5" /> CSV
          </Button>
          <Button variant="outline" size="sm" onClick={handlePrint}>
            <Printer className="mr-1 h-3.5 w-3.5" /> Print / Save PDF
          </Button>
        </div>

        {/* ---- Customer info strip ---- */}
        {customer && (
          <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              <span><strong>Code:</strong> {customer.customer_id}</span>
              <span><strong>Phone:</strong> {customer.phone || '—'}</span>
              <span><strong>Route:</strong> {(customer.route ?? customer.route_area ?? '') || '—'}</span>
              <span><strong>GSTIN:</strong> {customer.gstin || '—'}</span>
            </div>
          </div>
        )}

        {/* ---- Ledger table ---- */}
        <div className="scrollbar-thin max-h-[50vh] overflow-y-auto rounded-md border border-border">
          <Table>
            <TableHeader className="sticky top-0 bg-card z-10">
              <TableRow>
                <TableHead className="text-xs">Date</TableHead>
                <TableHead className="text-xs">Description</TableHead>
                <TableHead className="text-xs">Reference</TableHead>
                <TableHead className="text-right text-xs">Debit (Bill)</TableHead>
                <TableHead className="text-right text-xs">Credit (Paid/Return)</TableHead>
                <TableHead className="text-right text-xs">Balance</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {ledgerRows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={6} className="text-center text-xs text-muted-foreground py-4">
                    No transactions in the selected date range.
                  </TableCell>
                </TableRow>
              ) : (
                ledgerRows.map((row, i) => (
                  <TableRow key={i}>
                    <TableCell className="text-xs">{row.date ? formatDate(row.date) : '—'}</TableCell>
                    <TableCell className="text-xs">{row.description}</TableCell>
                    <TableCell className="font-mono text-[10px] text-muted-foreground">{row.reference}</TableCell>
                    <TableCell className="text-right text-xs">
                      {row.debit > 0 ? <span className="text-red-600">{formatINR(row.debit)}</span> : '—'}
                    </TableCell>
                    <TableCell className="text-right text-xs">
                      {row.credit > 0 ? <span className="text-emerald-600">{formatINR(row.credit)}</span> : '—'}
                    </TableCell>
                    <TableCell className="text-right text-xs font-semibold">
                      <span className={row.balance > 0 ? 'text-red-600' : 'text-emerald-600'}>
                        {formatINR(row.balance)}
                      </span>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>

        {/* ---- Summary box ---- */}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <div className="rounded-md border p-2 text-xs">
            <div className="text-[10px] uppercase text-muted-foreground">Total Billed</div>
            <div className="font-semibold text-red-600">{formatINR(summary.totalBilled)}</div>
          </div>
          <div className="rounded-md border p-2 text-xs">
            <div className="text-[10px] uppercase text-muted-foreground">Total Paid</div>
            <div className="font-semibold text-emerald-600">{formatINR(summary.totalPaid)}</div>
          </div>
          <div className="rounded-md border p-2 text-xs">
            <div className="text-[10px] uppercase text-muted-foreground">Total Claims</div>
            <div className="font-semibold text-purple-600">{formatINR(summary.totalClaims)}</div>
          </div>
          <div className="rounded-md border p-2 text-xs">
            <div className="text-[10px] uppercase text-muted-foreground">Net Closing Due</div>
            <div className={`font-bold ${summary.netClosing > 0 ? 'text-red-600' : 'text-emerald-600'}`}>
              {formatINR(summary.netClosing)}
            </div>
          </div>
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

// ---- Print HTML builder ----
function buildKhataHtml(
  customer: any,
  rows: LedgerRow[],
  summary: { totalBilled: number; totalPaid: number; totalClaims: number; netClosing: number },
  fromDate: string,
  toDate: string
): string {
  const rowsHtml = rows.map((r) => `
    <tr>
      <td>${r.date ? formatDate(r.date) : '—'}</td>
      <td>${r.description}</td>
      <td>${r.reference}</td>
      <td style="text-align:right;">${r.debit > 0 ? '₹' + r.debit.toFixed(2) : '—'}</td>
      <td style="text-align:right;">${r.credit > 0 ? '₹' + r.credit.toFixed(2) : '—'}</td>
      <td style="text-align:right;font-weight:bold;">₹${r.balance.toFixed(2)}</td>
    </tr>
  `).join('')

  return `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
@page { size: A4 portrait; margin: 10mm; }
body { font-family: Arial, sans-serif; font-size: 10px; color: #000; }
.header { text-align: center; margin-bottom: 3mm; }
.header h2 { margin: 0; font-size: 16px; }
.header .sub { font-size: 10px; }
.party { margin-bottom: 3mm; font-size: 10px; border: 1px solid #000; padding: 2mm; }
.party strong { font-weight: bold; }
table { width: 100%; border-collapse: collapse; }
th, td { border: 0.5pt solid #000; padding: 1.5pt 3pt; font-size: 9px; }
th { background: #f0f0f0; font-weight: bold; }
.summary { margin-top: 3mm; display: grid; grid-template-columns: 1fr 1fr 1fr 1fr; gap: 2mm; }
.summary div { border: 0.5pt solid #000; padding: 2mm; font-size: 9px; }
.summary .label { font-size: 8px; text-transform: uppercase; }
</style></head><body>
<div class="header">
  <h2>MATRI ENTERPRISE</h2>
  <div class="sub">Distributor Of: Too Yumm / Trsna Water / Manpasand</div>
  <div class="sub">GSTIN: 19DSFPM8845F1Z8 · Phone: 8777746395 / 9874532121</div>
  <div class="sub" style="font-weight:bold;margin-top:1mm;">Party Khata / Ledger Statement</div>
</div>
<div class="party">
  <strong>Party:</strong> ${customer?.name ?? 'Unknown'} &nbsp;
  <strong>Code:</strong> ${customer?.customer_id ?? ''} &nbsp;
  <strong>Phone:</strong> ${customer?.phone ?? '—'} &nbsp;
  <strong>Route:</strong> ${(customer?.route ?? customer?.route_area ?? '') || '—'} &nbsp;
  <strong>Period:</strong> ${fromDate ? formatDate(fromDate) : 'Beginning'} to ${toDate ? formatDate(toDate) : 'Today'}
</div>
<table>
<thead><tr><th>Date</th><th>Description</th><th>Reference</th><th style="text-align:right;">Debit</th><th style="text-align:right;">Credit</th><th style="text-align:right;">Balance</th></tr></thead>
<tbody>${rowsHtml}</tbody>
</table>
<div class="summary">
  <div><div class="label">Total Billed</div><div style="font-weight:bold;">₹${summary.totalBilled.toFixed(2)}</div></div>
  <div><div class="label">Total Paid</div><div style="font-weight:bold;">₹${summary.totalPaid.toFixed(2)}</div></div>
  <div><div class="label">Total Claims</div><div style="font-weight:bold;">₹${summary.totalClaims.toFixed(2)}</div></div>
  <div><div class="label">Net Closing Due</div><div style="font-weight:bold;font-size:11px;">₹${summary.netClosing.toFixed(2)}</div></div>
</div>
</body></html>`
}
