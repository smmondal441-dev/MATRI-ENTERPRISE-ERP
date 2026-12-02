'use client'

// Modal state-reset-on-open pattern triggers react-hooks/set-state-in-effect;
// the resets are intentional (each modal open should start with fresh filters).
/* eslint-disable react-hooks/set-state-in-effect */

// ============================================================================
// RateList — 1-Click Printable & Downloadable Product Rate List Generator
// ----------------------------------------------------------------------------
// Generates a brand-grouped product rate list from Product Master, in two
// modes:
//   1. "Market / Retailer Rate List" (default) — hides Purchase Rate and
//      Current Stock so the sheet can be WhatsApped / printed and shared
//      directly with shopkeepers.
//   2. "Internal Office Rate List" — adds Purchase Rate / Pcs and Current
//      Stock (Pcs) for internal use.
//
// Filters: Company / Brand dropdown, "In-Stock Items Only" checkbox, and a
// "Show MRP" checkbox (off by default — MRP is approximated as
// selling_rate_per_piece * 1.5 unless the product carries a real MRP column,
// which it currently doesn't; this hook is here for future expansion).
//
// Actions: "Print / Save PDF" (A4 portrait, firm header + footer disclaimer)
// and "Download CSV" (Matri-Enterprise-Rate-List-YYYY-MM-DD.csv).
//
// Pure computation over existing products + distributorSettings. NO schema
// changes.
// ============================================================================

import { useState, useMemo, useEffect } from 'react'
import { useProducts, useSettings } from '@/lib/hooks/use-erp'
import {
  getPurchaseRatePerPiece,
  getSellingRatePerPiece,
  getSellingRatePerOuterUnit,
} from '@/lib/services/repository'
import {
  formatINR,
  formatNumber,
  todayISO,
  downloadCSV,
} from '@/lib/utils/format'
import { printInvoiceInIframe } from '@/lib/print/printUtils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { useToast } from '@/hooks/use-toast'
import {
  X,
  Printer,
  Download,
  FileSpreadsheet,
} from 'lucide-react'
import type { Product } from '@/lib/db/dexie'

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

interface RateRow {
  brand: string
  productName: string
  sku: string
  packing: string
  pcsPerPeti: number
  mrp: number
  sellingRatePerPcs: number
  ratePerPeti: number
  purchaseRatePerPcs: number
  currentStock: number
  gstPercent: number
  inStock: boolean
}

interface RateListProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function RateList({ open, onOpenChange }: RateListProps) {
  const products = useProducts()
  const settings = useSettings()
  const { toast } = useToast()

  // ---- Mode + filters ----
  const [mode, setMode] = useState<'market' | 'internal'>('market')
  const [companyFilter, setCompanyFilter] = useState<string>('all')
  const [inStockOnly, setInStockOnly] = useState<boolean>(false)
  const [showMrp, setShowMrp] = useState<boolean>(false)
  const [search, setSearch] = useState<string>('')

  // Reset filters when the modal re-opens.
  useEffect(() => {
    if (open) {
      setMode('market')
      setCompanyFilter('all')
      setInStockOnly(false)
      setShowMrp(false)
      setSearch('')
    }
  }, [open])

  // ---- Distinct companies for the dropdown ----
  const companyOptions = useMemo(() => {
    const set = new Set<string>()
    for (const p of products ?? []) {
      const c = (p.company_name ?? '').trim()
      if (c) set.add(c)
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [products])

  // ---- Build rate rows with filters applied ----
  const rateRows: RateRow[] = useMemo(() => {
    const q = search.trim().toLowerCase()
    const rows: RateRow[] = []
    for (const p of products ?? []) {
      if (p.is_deleted) continue
      const brand = (p.company_name ?? '').trim() || 'Unbranded / Custom'
      // Company filter
      if (companyFilter !== 'all' && brand !== companyFilter) continue
      // Search filter
      if (q) {
        const name = p.name.toLowerCase()
        const sku = (p.sku ?? '').toLowerCase()
        if (!name.includes(q) && !sku.includes(q)) continue
      }
      const sellingRatePerPcs = getSellingRatePerPiece(p)
      const purchaseRatePerPcs = getPurchaseRatePerPiece(p)
      const ratePerPeti = getSellingRatePerOuterUnit(p)
      const currentStock = p.opening_stock_pcs ?? 0
      // MRP — the schema has no dedicated MRP column, so we approximate as
      // 1.5× selling rate (standard FMCG retail markup). The user can toggle
      // this column off entirely via the "Show MRP" checkbox.
      const mrp = sellingRatePerPcs * 1.5
      rows.push({
        brand,
        productName: p.name,
        sku: p.sku,
        packing: p.pack_size || '',
        pcsPerPeti: Number(p.conversion_factor) || 1,
        mrp,
        sellingRatePerPcs,
        ratePerPeti,
        purchaseRatePerPcs,
        currentStock,
        gstPercent: p.gst_percent,
        inStock: currentStock > 0,
      })
    }
    // Apply in-stock filter after computing
    const filtered = inStockOnly ? rows.filter((r) => r.inStock) : rows
    // Sort by brand → product name
    filtered.sort((a, b) => {
      if (a.brand !== b.brand) return a.brand.localeCompare(b.brand)
      return a.productName.localeCompare(b.productName)
    })
    return filtered
  }, [products, companyFilter, inStockOnly, search])

  // ---- Group by brand ----
  const brandGroups = useMemo(() => {
    const m = new Map<string, RateRow[]>()
    for (const r of rateRows) {
      let arr = m.get(r.brand)
      if (!arr) {
        arr = []
        m.set(r.brand, arr)
      }
      arr.push(r)
    }
    return Array.from(m.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([brand, rows]) => ({ brand, rows }))
  }, [rateRows])

  // ---- Export CSV ----
  const exportCsv = () => {
    if (rateRows.length === 0) {
      toast({ title: 'Nothing to export', variant: 'destructive' })
      return
    }
    const cols = mode === 'internal'
      ? ['Sl', 'Brand', 'Product Name', 'SKU', 'Packing', 'Pcs / Peti', 'MRP', 'Selling Rate / Pcs', 'Rate / Peti', 'Purchase Rate / Pcs', 'Current Stock (Pcs)', 'GST %']
      : ['Sl', 'Brand', 'Product Name', 'SKU', 'Packing', 'Pcs / Peti', 'MRP', 'Selling Rate / Pcs', 'Rate / Peti', 'GST %']
    const rows: (string | number)[][] = [
      [`${settings?.store_name || 'MATRI ENTERPRISE'} — Product Rate List`],
      [`Mode: ${mode === 'market' ? 'Market / Retailer' : 'Internal Office'} · Generated: ${todayISO()}`],
      [],
      cols,
    ]
    let sl = 1
    for (const g of brandGroups) {
      for (const r of g.rows) {
        const base: (string | number)[] = [
          sl++,
          g.brand,
          r.productName,
          r.sku,
          r.packing,
          r.pcsPerPeti,
          showMrp ? r.mrp.toFixed(2) : '',
          r.sellingRatePerPcs.toFixed(2),
          r.ratePerPeti.toFixed(2),
        ]
        if (mode === 'internal') {
          base.push(r.purchaseRatePerPcs.toFixed(2), r.currentStock, r.gstPercent)
        } else {
          base.push(r.gstPercent)
        }
        rows.push(base)
      }
    }
    downloadCSV(`${(settings?.store_name || 'Matri-Enterprise').replace(/\s+/g, '-')}-Rate-List-${todayISO()}`, rows)
    toast({ title: 'CSV downloaded', description: `${rateRows.length} products` })
  }

  // ---- Print / Save PDF ----
  const printRateList = () => {
    if (rateRows.length === 0) {
      toast({ title: 'Nothing to print', variant: 'destructive' })
      return
    }
    const html = buildRateListHtml(brandGroups, rateRows.length, {
      mode,
      showMrp,
      storeName: settings?.store_name || 'MATRI ENTERPRISE',
      storeAddress: settings?.address || '',
      storePhone: settings?.phone || '',
      storeGstin: settings?.gstin || '',
    })
    const css = buildRateListCss()
    printInvoiceInIframe(html, css)
  }

  // ----------------------------------------------------------------------------
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[95vh] max-w-6xl w-[97vw] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <FileSpreadsheet className="h-5 w-5" />
            <span>Product Rate List</span>
            <span className="rounded bg-muted px-2 py-0.5 text-xs font-normal text-muted-foreground">
              {rateRows.length} products · {brandGroups.length} brand{brandGroups.length === 1 ? '' : 's'}
            </span>
          </DialogTitle>
        </DialogHeader>

        {/* ---- Mode toggle + filters ---- */}
        <div className="rounded-md border border-border bg-muted/30 p-3 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-medium text-muted-foreground">Mode:</span>
            <Button
              type="button"
              size="sm"
              variant={mode === 'market' ? 'default' : 'outline'}
              className="h-7 text-xs"
              onClick={() => setMode('market')}
              title="Hides Purchase Rate + Stock — safe to share with shopkeepers"
            >
              Market / Retailer
            </Button>
            <Button
              type="button"
              size="sm"
              variant={mode === 'internal' ? 'default' : 'outline'}
              className="h-7 text-xs"
              onClick={() => setMode('internal')}
              title="Includes Purchase Rate + Current Stock for office use"
            >
              Internal Office
            </Button>
            <div className="ml-auto flex items-end gap-2">
              <Button variant="outline" size="sm" onClick={printRateList} className="h-9">
                <Printer className="mr-1 h-3.5 w-3.5" /> Print / Save PDF
              </Button>
              <Button variant="outline" size="sm" onClick={exportCsv} className="h-9">
                <Download className="mr-1 h-3.5 w-3.5" /> CSV
              </Button>
            </div>
          </div>
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <div>
              <Label className="mb-1 block text-xs font-medium">Company / Brand</Label>
              <Select value={companyFilter} onValueChange={setCompanyFilter}>
                <SelectTrigger className="h-9 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Companies</SelectItem>
                  {companyOptions.map((c) => (
                    <SelectItem key={c} value={c}>{c}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label className="mb-1 block text-xs font-medium">Search</Label>
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Name / SKU…"
                className="h-9 text-xs"
              />
            </div>
            <div className="flex items-end gap-4 pb-1">
              <label className="flex items-center gap-2 text-xs">
                <Checkbox
                  checked={inStockOnly}
                  onCheckedChange={(v) => setInStockOnly(v === true)}
                />
                <span>In-Stock Items Only</span>
              </label>
              <label className="flex items-center gap-2 text-xs">
                <Checkbox
                  checked={showMrp}
                  onCheckedChange={(v) => setShowMrp(v === true)}
                />
                <span>Show MRP</span>
              </label>
            </div>
          </div>
        </div>

        {/* ---- Rate list table (brand-grouped) ---- */}
        {rateRows.length === 0 ? (
          <div className="rounded-md border border-dashed border-border p-8 text-center text-sm text-muted-foreground">
            <FileSpreadsheet className="mx-auto mb-2 h-8 w-8 opacity-40" />
            No products match the selected filters.
          </div>
        ) : (
          <div className="scrollbar-thin max-h-[60vh] overflow-auto rounded-md border border-border">
            <table className="w-full text-xs">
              <thead className="sticky top-0 z-10 bg-card">
                <tr className="border-b border-border">
                  <th className="px-2 py-2 text-left font-semibold">Sl</th>
                  <th className="px-2 py-2 text-left font-semibold">Product Name</th>
                  <th className="px-2 py-2 text-left font-semibold">Packing</th>
                  {showMrp && <th className="px-2 py-2 text-right font-semibold">MRP</th>}
                  <th className="px-2 py-2 text-right font-semibold">Sell / Pcs</th>
                  <th className="px-2 py-2 text-right font-semibold">Rate / Peti</th>
                  {mode === 'internal' && (
                    <>
                      <th className="px-2 py-2 text-right font-semibold">Buy / Pcs</th>
                      <th className="px-2 py-2 text-right font-semibold">Stock</th>
                    </>
                  )}
                  <th className="px-2 py-2 text-right font-semibold">GST %</th>
                </tr>
              </thead>
              <tbody>
                {brandGroups.map((g) => (
                  <BrandRateRows key={g.brand} brand={g.brand} rows={g.rows} mode={mode} showMrp={showMrp} />
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* ---- Footer actions ---- */}
        <div className="flex items-center justify-end gap-2 border-t border-border pt-3">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            <X className="mr-1 h-3.5 w-3.5" /> Close
          </Button>
          <Button onClick={printRateList} disabled={rateRows.length === 0}>
            <Printer className="mr-1 h-3.5 w-3.5" /> Print / Save PDF
          </Button>
          <Button variant="outline" onClick={exportCsv} disabled={rateRows.length === 0}>
            <Download className="mr-1 h-3.5 w-3.5" /> Download CSV
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  )
}

// ----------------------------------------------------------------------------
// BrandRateRows — brand header + product rows
// ----------------------------------------------------------------------------

function BrandRateRows({
  brand,
  rows,
  mode,
  showMrp,
}: {
  brand: string
  rows: RateRow[]
  mode: 'market' | 'internal'
  showMrp: boolean
}) {
  return (
    <>
      <tr className="border-b border-border bg-muted/40">
        <td
          colSpan={mode === 'internal' ? (showMrp ? 9 : 8) : (showMrp ? 7 : 6)}
          className="px-2 py-1.5 text-xs font-bold uppercase tracking-wide"
        >
          {brand}
          <span className="ml-2 font-normal text-muted-foreground">
            ({rows.length} product{rows.length === 1 ? '' : 's'})
          </span>
        </td>
      </tr>
      {rows.map((r, i) => (
        <tr key={`${brand}-${i}`} className="border-b border-border/50 hover:bg-muted/20">
          <td className="px-2 py-1.5 text-muted-foreground">{i + 1}</td>
          <td className="px-2 py-1.5">
            <div className="font-medium">{r.productName}</div>
            {r.sku && (
              <div className="font-mono text-[10px] text-muted-foreground">{r.sku}</div>
            )}
          </td>
          <td className="px-2 py-1.5 text-muted-foreground">
            {r.packing || '—'}
            {r.pcsPerPeti > 1 && (
              <span className="ml-1 text-[10px]">(1 = {r.pcsPerPeti} pcs)</span>
            )}
          </td>
          {showMrp && (
            <td className="px-2 py-1.5 text-right text-muted-foreground">
              {formatINR(r.mrp)}
            </td>
          )}
          <td className="px-2 py-1.5 text-right font-semibold">
            {formatINR(r.sellingRatePerPcs)}
          </td>
          <td className="px-2 py-1.5 text-right font-semibold">
            {formatINR(r.ratePerPeti)}
          </td>
          {mode === 'internal' && (
            <>
              <td className="px-2 py-1.5 text-right text-muted-foreground">
                {formatINR(r.purchaseRatePerPcs)}
              </td>
              <td className={`px-2 py-1.5 text-right ${r.inStock ? 'text-emerald-700' : 'text-red-600'}`}>
                {formatNumber(r.currentStock, 0)}
              </td>
            </>
          )}
          <td className="px-2 py-1.5 text-right text-muted-foreground">
            {r.gstPercent}%
          </td>
        </tr>
      ))}
    </>
  )
}

// ----------------------------------------------------------------------------
// Print HTML + CSS builders
// ----------------------------------------------------------------------------

interface PrintCtx {
  mode: 'market' | 'internal'
  showMrp: boolean
  storeName: string
  storeAddress: string
  storePhone: string
  storeGstin: string
}

function buildRateListHtml(
  brandGroups: Array<{ brand: string; rows: RateRow[] }>,
  totalProducts: number,
  ctx: PrintCtx
): string {
  const isInternal = ctx.mode === 'internal'
  const modeLabel = isInternal ? 'Internal Office Rate List' : 'Market / Retailer Rate List'

  // Compute column count for colspan
  const colCount =
    3 + // Sl, Product Name, Packing
    (ctx.showMrp ? 1 : 0) + // MRP
    2 + // Sell/Pcs, Rate/Peti
    (isInternal ? 2 : 0) + // Buy/Pcs, Stock
    1 // GST %

  const brandBlocks = brandGroups
    .map((g) => {
      const rows = g.rows
        .map(
          (r, i) => `
        <tr>
          <td style="padding:3px 5px; border:1px solid #000; text-align:center;">${i + 1}</td>
          <td style="padding:3px 5px; border:1px solid #000;">
            <strong>${escapeHtml(r.productName)}</strong>
            ${r.sku ? `<div style="font-size:8px; color:#555;">${escapeHtml(r.sku)}</div>` : ''}
          </td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:center;">
            ${escapeHtml(r.packing || '—')}
            ${r.pcsPerPeti > 1 ? `<div style="font-size:8px;">1 = ${r.pcsPerPeti} pcs</div>` : ''}
          </td>
          ${ctx.showMrp ? `<td style="padding:3px 5px; border:1px solid #000; text-align:right;">${formatINR(r.mrp)}</td>` : ''}
          <td style="padding:3px 5px; border:1px solid #000; text-align:right; font-weight:700;">${formatINR(r.sellingRatePerPcs)}</td>
          <td style="padding:3px 5px; border:1px solid #000; text-align:right; font-weight:700;">${formatINR(r.ratePerPeti)}</td>
          ${isInternal ? `<td style="padding:3px 5px; border:1px solid #000; text-align:right; color:#555;">${formatINR(r.purchaseRatePerPcs)}</td>` : ''}
          ${isInternal ? `<td style="padding:3px 5px; border:1px solid #000; text-align:right; color:${r.inStock ? '#047857' : '#b91c1c'};">${formatNumber(r.currentStock, 0)}</td>` : ''}
          <td style="padding:3px 5px; border:1px solid #000; text-align:right;">${r.gstPercent}%</td>
        </tr>`
        )
        .join('')
      return `
      <tr style="background:#e5e7eb;">
        <td colspan="${colCount}" style="padding:4px 6px; border:1px solid #000; font-weight:700; text-transform:uppercase; font-size:11px;">
          ${escapeHtml(g.brand)} <span style="font-weight:400; color:#555;">(${g.rows.length} product${g.rows.length === 1 ? '' : 's'})</span>
        </td>
      </tr>
      ${rows}`
    })
    .join('')

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(ctx.storeName)} — Product Rate List — ${todayISO()}</title>
</head>
<body style="font-family: 'Noto Sans', 'Helvetica', sans-serif; color:#000; margin:0; padding:8mm;">
  <div style="text-align:center; margin-bottom:6px;">
    <div style="font-size:9px; font-weight:700; letter-spacing:1px;">${escapeHtml(modeLabel.toUpperCase())}</div>
    <div style="font-size:20px; font-weight:800; letter-spacing:1px; margin-top:2px;">${escapeHtml(ctx.storeName)}</div>
    ${ctx.storeAddress ? `<div style="font-size:9px;">${escapeHtml(ctx.storeAddress)}</div>` : ''}
    <div style="font-size:9px;">
      ${ctx.storePhone ? `<strong>Phone:</strong> ${escapeHtml(ctx.storePhone)} &nbsp;·&nbsp;` : ''}
      ${ctx.storeGstin ? `<strong>GSTIN:</strong> <span style="font-family:monospace;">${escapeHtml(ctx.storeGstin)}</span>` : ''}
    </div>
  </div>

  <div style="display:flex; justify-content:space-between; font-size:10px; border:2px solid #000; padding:4px 6px; margin-bottom:6px;">
    <div><strong>Effective Date:</strong> ${todayISO()}</div>
    <div><strong>Mode:</strong> ${escapeHtml(modeLabel)}</div>
    <div><strong>Products:</strong> ${totalProducts}</div>
  </div>

  <table style="width:100%; border-collapse:collapse; font-size:10px;">
    <thead>
      <tr style="background:#e5e7eb;">
        <th style="padding:4px 5px; border:1px solid #000; width:24px;">Sl</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:left;">Product Name</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:center;">Packing</th>
        ${ctx.showMrp ? `<th style="padding:4px 5px; border:1px solid #000; text-align:right;">MRP</th>` : ''}
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Sell / Pcs</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Rate / Peti</th>
        ${isInternal ? `<th style="padding:4px 5px; border:1px solid #000; text-align:right;">Buy / Pcs</th>` : ''}
        ${isInternal ? `<th style="padding:4px 5px; border:1px solid #000; text-align:right;">Stock</th>` : ''}
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">GST %</th>
      </tr>
    </thead>
    <tbody>
      ${brandBlocks || '<tr><td colspan="' + colCount + '" style="padding:8px; text-align:center; border:1px solid #000;">No products match the selected filters.</td></tr>'}
    </tbody>
  </table>

  <div style="margin-top:8mm; text-align:center; font-size:9px; font-style:italic; color:#555;">
    Rates are subject to change without prior notice. · All amounts in ₹ (INR).
  </div>
  <div style="margin-top:10mm; display:flex; justify-content:space-between; font-size:10px;">
    <div style="text-align:center; width:45%;">
      <div style="border-top:1px solid #000; padding-top:2px;">For, ${escapeHtml(ctx.storeName)}</div>
      <div style="font-size:8px; color:#555;">Authorised Signatory</div>
    </div>
    <div style="text-align:center; width:45%;">
      <div style="border-top:1px solid #000; padding-top:2px;">Customer Acknowledgement</div>
      <div style="font-size:8px; color:#555;">Received a copy of the above rate list</div>
    </div>
  </div>
</body>
</html>`
}

function buildRateListCss(): string {
  return `
@page {
  size: A4 portrait;
  margin: 10mm;
}
@media print {
  body { padding: 0 !important; }
  table { page-break-inside: auto; }
  tr { page-break-inside: avoid; }
  thead { display: table-header-group; }
}
`
}

function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
