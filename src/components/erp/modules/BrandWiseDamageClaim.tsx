'use client'

// ============================================================================
// BrandWiseDamageClaim — Brand / Company-Wise Damage Claim Summary Report
// ----------------------------------------------------------------------------
// Aggregates ALL non-restocked damage entries across both:
//   • Customer Damage Returns (sales_returns where restock === false)
//   • Godown Damages (damages where damage_source === 'godown' or undefined)
//
// Grouped by Company / Brand (falling back to "Unbranded / Custom" when blank).
// For each brand, shows distinct SKU count, customer-return damage pcs, godown
// damage pcs, total claimable pcs, claim value at purchase rate, and an
// expandable itemized SKU breakdown.
//
// Exposes:
//   • Brand filter (All Brands / specific Brand)
//   • Date Range filter (from / to)
//   • "Print / Save Company Claim PDF" — opens a print-ready iframe with the
//     Matri Enterprise header + signature lines (Distributor + Company Sales
//     Officer / ASM)
//   • "Download CSV" — exports the summary table
//
// Mounted as a tab inside both StockReturns.tsx and Damages.tsx.
// ============================================================================

import { useState, useMemo } from 'react'
import {
  useProducts,
  useDamages,
  useSalesReturns,
} from '@/lib/hooks/use-erp'
import {
  formatINR,
  formatNumber,
  formatDate,
  downloadCSV,
  todayISO,
} from '@/lib/utils/format'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useToast } from '@/hooks/use-toast'
import {
  Download,
  Printer,
  ChevronDown,
  ChevronRight,
  FileText,
} from 'lucide-react'

// ----------------------------------------------------------------------------
// Types
// ----------------------------------------------------------------------------

interface BrandRow {
  brand: string
  distinctSkus: number
  custReturnPcs: number
  godownPcs: number
  totalPcs: number
  claimValue: number
  // Itemized SKU breakdown — shown when the brand row is expanded.
  items: Array<{
    productName: string
    productSku: string
    packSize: string
    custReturnPcs: number
    godownPcs: number
    totalPcs: number
    purchaseRate: number
    claimValue: number
  }>
}

// ----------------------------------------------------------------------------
// Constants (Matri Enterprise branding — matches the printable invoice header)
// ----------------------------------------------------------------------------

const STORE_NAME = 'MATRI ENTERPRISE'
const STORE_SUBTITLE = 'Distributor Of : Too Yumn / Trsna Water / Manpasand'
const STORE_ADDRESS = '51, ELACHI CHAKRABORTYPARA ROAD, KOLKATA-700 151'
const STORE_GSTIN = '19DSFPM8845F1Z8'
const STORE_MOBILE = '8777746395 / 9874532121'

// ----------------------------------------------------------------------------
// Component
// ----------------------------------------------------------------------------

export function BrandWiseDamageClaim() {
  const products = useProducts()
  const damages = useDamages()
  const salesReturns = useSalesReturns()
  const { toast } = useToast()

  // ---- Filters ----
  const [brandFilter, setBrandFilter] = useState<string>('all')
  const [fromDate, setFromDate] = useState<string>('')
  const [toDate, setToDate] = useState<string>('')
  const [expandedBrand, setExpandedBrand] = useState<string | null>(null)

  // ---- Build productId → product lookup ----
  const productMap = useMemo(() => {
    const m = new Map<string, { name: string; sku: string; company: string; packSize: string; purchaseRate: number }>()
    for (const p of products ?? []) {
      if (p.id == null) continue
      // purchaseRate per piece — used for claim valuation at cost.
      const purchaseRate =
        (typeof p.purchase_rate_per_piece === 'number' && p.purchase_rate_per_piece > 0
          ? p.purchase_rate_per_piece
          : (typeof p.purchase_rate_per_pcs === 'number' && p.purchase_rate_per_pcs > 0
              ? p.purchase_rate_per_pcs
              : (p.purchase_rate_per_outer_unit ?? 0) / (p.conversion_factor || 1))) || 0
      m.set(String(p.id), {
        name: p.name,
        sku: p.sku,
        company: (p.company_name ?? '').trim(),
        packSize: p.pack_size || '',
        purchaseRate,
      })
    }
    return m
  }, [products])

  // ---- Apply date filter ----
  const inDateRange = (dateStr: string): boolean => {
    if (!dateStr) return true
    const d = dateStr.slice(0, 10)
    if (fromDate && d < fromDate) return false
    if (toDate && d > toDate) return false
    return true
  }

  // ---- Aggregate: customer damage returns (sales_returns restock=false) ----
  // + godown damages (damages.damage_source !== 'store')
  const brandRows: BrandRow[] = useMemo(() => {
    const byBrand = new Map<string, BrandRow>()

    const getOrCreate = (brand: string): BrandRow => {
      let row = byBrand.get(brand)
      if (!row) {
        row = {
          brand,
          distinctSkus: 0,
          custReturnPcs: 0,
          godownPcs: 0,
          totalPcs: 0,
          claimValue: 0,
          items: [],
        }
        byBrand.set(brand, row)
      }
      return row
    }

    const getItem = (
      row: BrandRow,
      productName: string,
      productSku: string,
      packSize: string,
      purchaseRate: number
    ) => {
      let it = row.items.find(
        (i) => i.productName === productName && i.productSku === productSku
      )
      if (!it) {
        it = {
          productName,
          productSku,
          packSize,
          custReturnPcs: 0,
          godownPcs: 0,
          totalPcs: 0,
          purchaseRate,
          claimValue: 0,
        }
        row.items.push(it)
      }
      return it
    }

    // 1) Customer Damage Returns (sales_returns where restock === false)
    for (const r of salesReturns ?? []) {
      // Skip fresh/good returns (restock === true). Only damage claims
      // (restock === false) are claimable against the company.
      if (r.restock) continue
      if (!inDateRange(r.date)) continue
      const prod = productMap.get(String(r.product_id))
      const brand = prod?.company || 'Unbranded / Custom'
      const row = getOrCreate(brand)
      row.custReturnPcs += r.total_pcs
      row.totalPcs += r.total_pcs
      const itemClaim = r.total_pcs * (prod?.purchaseRate ?? 0)
      row.claimValue += itemClaim
      const it = getItem(
        row,
        r.product_name || prod?.name || 'Unknown',
        r.product_sku || prod?.sku || '',
        prod?.packSize || '',
        prod?.purchaseRate ?? 0
      )
      it.custReturnPcs += r.total_pcs
      it.totalPcs += r.total_pcs
      it.claimValue += itemClaim
    }

    // 2) Godown Damages (damages.damage_source === 'godown' or undefined)
    for (const d of damages ?? []) {
      // Skip store damages — those are tracked separately as "Damaged Stock
      // (Store)" and are NOT claimable against the supplier (they were
      // damaged at the retailer, not in godown transit).
      if (d.damage_source === 'store') continue
      if (!inDateRange(d.date)) continue
      const prod = productMap.get(String(d.product_id))
      const brand = prod?.company || 'Unbranded / Custom'
      const row = getOrCreate(brand)
      row.godownPcs += d.total_pcs
      row.totalPcs += d.total_pcs
      // Use the damage's own expense_value (already computed at creation
      // time from the product's purchase rate). Falls back to recomputing
      // if expense_value is 0 (legacy rows).
      const itemClaim =
        d.expense_value > 0
          ? d.expense_value
          : d.total_pcs * (prod?.purchaseRate ?? 0)
      row.claimValue += itemClaim
      const it = getItem(
        row,
        d.product_name || prod?.name || 'Unknown',
        d.product_sku || prod?.sku || '',
        prod?.packSize || '',
        prod?.purchaseRate ?? 0
      )
      it.godownPcs += d.total_pcs
      it.totalPcs += d.total_pcs
      it.claimValue += itemClaim
    }

    // Compute distinctSkus per brand + sort by totalPcs desc
    const rows = Array.from(byBrand.values())
    for (const r of rows) {
      r.distinctSkus = r.items.length
      r.items.sort((a, b) => b.totalPcs - a.totalPcs)
    }
    rows.sort((a, b) => b.totalPcs - a.totalPcs)
    return rows
  }, [salesReturns, damages, productMap, fromDate, toDate])

  // ---- Apply brand filter ----
  const filteredRows = useMemo(() => {
    if (brandFilter === 'all') return brandRows
    return brandRows.filter((r) => r.brand === brandFilter)
  }, [brandRows, brandFilter])

  // ---- Brand dropdown options ----
  const brandOptions = useMemo(() => {
    return brandRows.map((r) => r.brand).sort((a, b) => a.localeCompare(b))
  }, [brandRows])

  // ---- Totals ----
  const grandTotals = useMemo(() => {
    return filteredRows.reduce(
      (acc, r) => {
        acc.custReturnPcs += r.custReturnPcs
        acc.godownPcs += r.godownPcs
        acc.totalPcs += r.totalPcs
        acc.claimValue += r.claimValue
        acc.distinctSkus += r.distinctSkus
        return acc
      },
      { custReturnPcs: 0, godownPcs: 0, totalPcs: 0, claimValue: 0, distinctSkus: 0 }
    )
  }, [filteredRows])

  // ----------------------------------------------------------------------------
  // CSV export
  // ----------------------------------------------------------------------------
  const exportCsv = () => {
    const rows: (string | number)[][] = [
      ['Brand-Wise Damage Claim Summary'],
      [`Generated: ${todayISO()}`, `From: ${fromDate || 'all'}`, `To: ${toDate || 'all'}`],
      [],
      [
        'Company / Brand',
        'Distinct SKUs',
        'Customer Return Damage (Pcs)',
        'Godown Damage (Pcs)',
        'Total Claimable Pcs',
        'Claim Value at Purchase Rate (₹)',
      ],
      ...filteredRows.map((r) => [
        r.brand,
        r.distinctSkus,
        r.custReturnPcs,
        r.godownPcs,
        r.totalPcs,
        r.claimValue.toFixed(2),
      ]),
      [],
      [
        'TOTAL',
        grandTotals.distinctSkus,
        grandTotals.custReturnPcs,
        grandTotals.godownPcs,
        grandTotals.totalPcs,
        grandTotals.claimValue.toFixed(2),
      ],
    ]
    // Append itemized breakdown for each brand
    rows.push([])
    rows.push(['--- Itemized SKU Breakdown ---'])
    rows.push([
      'Brand',
      'Product Name',
      'SKU',
      'Packing',
      'Cust. Return Pcs',
      'Godown Damage Pcs',
      'Total Pcs',
      'Purchase Rate',
      'Claim Value',
    ])
    for (const r of filteredRows) {
      for (const it of r.items) {
        rows.push([
          r.brand,
          it.productName,
          it.productSku,
          it.packSize,
          it.custReturnPcs,
          it.godownPcs,
          it.totalPcs,
          it.purchaseRate.toFixed(4),
          it.claimValue.toFixed(2),
        ])
      }
    }
    downloadCSV(`brand-wise-damage-claim-${todayISO()}`, rows)
    toast({ title: 'CSV downloaded', description: `${filteredRows.length} brand row(s)` })
  }

  // ----------------------------------------------------------------------------
  // Print / Save Company Claim PDF — opens a print-ready iframe
  // ----------------------------------------------------------------------------
  const printClaim = () => {
    const html = buildClaimHtml(filteredRows, grandTotals, {
      fromDate,
      toDate,
      brandFilter,
    })
    const css = buildClaimCss()
    // Use the same isolated-iframe print utility as the invoice printer.
    import('@/lib/print/printUtils').then(({ printInvoiceInIframe }) => {
      printInvoiceInIframe(html, css)
    })
  }

  // ----------------------------------------------------------------------------
  return (
    <div className="space-y-4">
      {/* ---- Filter bar ---- */}
      <Card>
        <CardContent className="p-3">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <Label className="mb-1 block text-xs font-medium">Brand / Company</Label>
              <Select value={brandFilter} onValueChange={setBrandFilter}>
                <SelectTrigger className="h-9 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All Brands</SelectItem>
                  {brandOptions.map((b) => (
                    <SelectItem key={b} value={b}>
                      {b}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label className="mb-1 block text-xs font-medium">From Date</Label>
              <Input
                type="date"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
                className="h-9 text-xs"
              />
            </div>
            <div>
              <Label className="mb-1 block text-xs font-medium">To Date</Label>
              <Input
                type="date"
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
                className="h-9 text-xs"
              />
            </div>
            <div className="flex items-end gap-2">
              <Button variant="outline" size="sm" onClick={printClaim} className="h-9">
                <Printer className="mr-1 h-3.5 w-3.5" /> Print / Save PDF
              </Button>
              <Button variant="outline" size="sm" onClick={exportCsv} className="h-9">
                <Download className="mr-1 h-3.5 w-3.5" /> CSV
              </Button>
            </div>
          </div>
          {(fromDate || toDate) && (
            <div className="mt-2 flex items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                className="h-7 text-xs"
                onClick={() => {
                  setFromDate('')
                  setToDate('')
                }}
              >
                Clear date filter
              </Button>
            </div>
          )}
        </CardContent>
      </Card>

      {/* ---- Summary cards ---- */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatCard
          label="Brands"
          value={String(filteredRows.length)}
          sub={`${grandTotals.distinctSkus} distinct SKUs`}
        />
        <StatCard
          label="Cust. Return Damage"
          value={formatNumber(grandTotals.custReturnPcs, 0)}
          sub="Pcs (non-restocked)"
          variant="warning"
        />
        <StatCard
          label="Godown Damage"
          value={formatNumber(grandTotals.godownPcs, 0)}
          sub="Pcs"
          variant="danger"
        />
        <StatCard
          label="Total Claim Value"
          value={formatINR(grandTotals.claimValue)}
          sub={`${formatNumber(grandTotals.totalPcs, 0)} Pcs claimable`}
          variant="info"
        />
      </div>

      {/* ---- Summary table ---- */}
      <Card>
        <CardHeader className="flex flex-row items-center justify-between pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <FileText className="h-4 w-4" />
            Brand-Wise Damage Claim Summary
          </CardTitle>
          <span className="text-[11px] text-muted-foreground">
            Click a brand row to expand its SKU breakdown
          </span>
        </CardHeader>
        <CardContent>
          {filteredRows.length === 0 ? (
            <div className="p-6 text-center text-sm text-muted-foreground">
              No damage claims in the selected range. Adjust the filters above or
              record customer / godown damage entries first.
            </div>
          ) : (
            <div className="scrollbar-thin overflow-auto rounded-md border border-border">
              <Table>
                <TableHeader className="sticky top-0 bg-card z-10">
                  <TableRow>
                    <TableHead className="text-xs">Company / Brand</TableHead>
                    <TableHead className="text-right text-xs">Distinct SKUs</TableHead>
                    <TableHead className="text-right text-xs">Cust. Return Damage (Pcs)</TableHead>
                    <TableHead className="text-right text-xs">Godown Damage (Pcs)</TableHead>
                    <TableHead className="text-right text-xs">Total Claimable Pcs</TableHead>
                    <TableHead className="text-right text-xs">Claim Value @ Purchase (₹)</TableHead>
                    <TableHead className="text-right text-xs">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filteredRows.flatMap((r) => {
                    const isExpanded = expandedBrand === r.brand
                    const summaryRow = (
                      <TableRow
                        key={r.brand}
                        className="cursor-pointer hover:bg-muted/40"
                        onClick={() =>
                          setExpandedBrand(isExpanded ? null : r.brand)
                        }
                      >
                        <TableCell className="text-xs font-semibold">
                          <div className="flex items-center gap-1.5">
                            {isExpanded ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                            {r.brand}
                          </div>
                        </TableCell>
                        <TableCell className="text-right text-xs">{r.distinctSkus}</TableCell>
                        <TableCell className="text-right text-xs text-amber-700">
                          {formatNumber(r.custReturnPcs, 0)}
                        </TableCell>
                        <TableCell className="text-right text-xs text-red-700">
                          {formatNumber(r.godownPcs, 0)}
                        </TableCell>
                        <TableCell className="text-right text-xs font-semibold">
                          {formatNumber(r.totalPcs, 0)}
                        </TableCell>
                        <TableCell className="text-right text-xs font-semibold text-red-700">
                          {formatINR(r.claimValue)}
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 text-xs"
                            onClick={(e) => {
                              e.stopPropagation()
                              setExpandedBrand(isExpanded ? null : r.brand)
                            }}
                          >
                            {isExpanded ? 'Hide' : 'View'} SKUs
                          </Button>
                        </TableCell>
                      </TableRow>
                    )
                    const detailRow = isExpanded ? (
                      <TableRow key={`${r.brand}-detail`} className="bg-muted/20">
                        <TableCell colSpan={7} className="p-2">
                          <div className="rounded-md border border-border bg-card">
                            <Table>
                              <TableHeader>
                                <TableRow>
                                  <TableHead className="text-xs">Product Name</TableHead>
                                  <TableHead className="text-xs">Packing</TableHead>
                                  <TableHead className="text-right text-xs">Cust. Return Pcs</TableHead>
                                  <TableHead className="text-right text-xs">Godown Damage Pcs</TableHead>
                                  <TableHead className="text-right text-xs">Total Pcs</TableHead>
                                  <TableHead className="text-right text-xs">Purchase Rate</TableHead>
                                  <TableHead className="text-right text-xs">Claim Value</TableHead>
                                </TableRow>
                              </TableHeader>
                              <TableBody>
                                {r.items.map((it, i) => (
                                  <TableRow key={i}>
                                    <TableCell className="text-xs">
                                      <div className="font-medium">{it.productName}</div>
                                      <div className="font-mono text-[10px] text-muted-foreground">
                                        {it.productSku}
                                      </div>
                                    </TableCell>
                                    <TableCell className="text-xs text-muted-foreground">
                                      {it.packSize || '—'}
                                    </TableCell>
                                    <TableCell className="text-right text-xs text-amber-700">
                                      {formatNumber(it.custReturnPcs, 0)}
                                    </TableCell>
                                    <TableCell className="text-right text-xs text-red-700">
                                      {formatNumber(it.godownPcs, 0)}
                                    </TableCell>
                                    <TableCell className="text-right text-xs font-semibold">
                                      {formatNumber(it.totalPcs, 0)}
                                    </TableCell>
                                    <TableCell className="text-right text-xs">
                                      {formatINR(it.purchaseRate)}
                                    </TableCell>
                                    <TableCell className="text-right text-xs font-semibold text-red-700">
                                      {formatINR(it.claimValue)}
                                    </TableCell>
                                  </TableRow>
                                ))}
                              </TableBody>
                            </Table>
                          </div>
                        </TableCell>
                      </TableRow>
                    ) : null
                    return [summaryRow, detailRow]
                  })}
                  {/* Grand total row */}
                  <TableRow className="border-t-2 border-border bg-muted/30 font-semibold">
                    <TableCell className="text-xs">TOTAL</TableCell>
                    <TableCell className="text-right text-xs">{grandTotals.distinctSkus}</TableCell>
                    <TableCell className="text-right text-xs text-amber-700">
                      {formatNumber(grandTotals.custReturnPcs, 0)}
                    </TableCell>
                    <TableCell className="text-right text-xs text-red-700">
                      {formatNumber(grandTotals.godownPcs, 0)}
                    </TableCell>
                    <TableCell className="text-right text-xs">
                      {formatNumber(grandTotals.totalPcs, 0)}
                    </TableCell>
                    <TableCell className="text-right text-xs text-red-700">
                      {formatINR(grandTotals.claimValue)}
                    </TableCell>
                    <TableCell></TableCell>
                  </TableRow>
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  )
}

// ----------------------------------------------------------------------------
// Print HTML + CSS builders for the Company Claim PDF
// ----------------------------------------------------------------------------

function buildClaimHtml(
  rows: BrandRow[],
  totals: { custReturnPcs: number; godownPcs: number; totalPcs: number; claimValue: number; distinctSkus: number },
  filters: { fromDate: string; toDate: string; brandFilter: string }
): string {
  const dateRangeLabel =
    filters.fromDate || filters.toDate
      ? `${filters.fromDate || 'start'} → ${filters.toDate || 'today'}`
      : 'All dates'
  const brandLabel = filters.brandFilter === 'all' ? 'All Brands' : filters.brandFilter

  const itemizedRows = rows
    .map((r) => {
      const skuRows = r.items
        .map(
          (it) => `
        <tr>
          <td style="padding:2px 4px;border:1px solid #000;">${escapeHtml(r.brand)}</td>
          <td style="padding:2px 4px;border:1px solid #000;">${escapeHtml(it.productName)}<br><span style="font-size:8px;color:#555;">${escapeHtml(it.productSku)}</span></td>
          <td style="padding:2px 4px;border:1px solid #000;text-align:center;">${escapeHtml(it.packSize || '—')}</td>
          <td style="padding:2px 4px;border:1px solid #000;text-align:right;">${formatNumber(it.custReturnPcs, 0)}</td>
          <td style="padding:2px 4px;border:1px solid #000;text-align:right;">${formatNumber(it.godownPcs, 0)}</td>
          <td style="padding:2px 4px;border:1px solid #000;text-align:right;font-weight:600;">${formatNumber(it.totalPcs, 0)}</td>
          <td style="padding:2px 4px;border:1px solid #000;text-align:right;">${formatINR(it.purchaseRate)}</td>
          <td style="padding:2px 4px;border:1px solid #000;text-align:right;color:#b91c1c;font-weight:600;">${formatINR(it.claimValue)}</td>
        </tr>`
        )
        .join('')
      return skuRows
    })
    .join('')

  const summaryRows = rows
    .map(
      (r) => `
    <tr>
      <td style="padding:3px 5px;border:1px solid #000;font-weight:600;">${escapeHtml(r.brand)}</td>
      <td style="padding:3px 5px;border:1px solid #000;text-align:right;">${r.distinctSkus}</td>
      <td style="padding:3px 5px;border:1px solid #000;text-align:right;color:#b45309;">${formatNumber(r.custReturnPcs, 0)}</td>
      <td style="padding:3px 5px;border:1px solid #000;text-align:right;color:#b91c1c;">${formatNumber(r.godownPcs, 0)}</td>
      <td style="padding:3px 5px;border:1px solid #000;text-align:right;font-weight:600;">${formatNumber(r.totalPcs, 0)}</td>
      <td style="padding:3px 5px;border:1px solid #000;text-align:right;color:#b91c1c;font-weight:600;">${formatINR(r.claimValue)}</td>
    </tr>`
    )
    .join('')

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Brand-Wise Damage Claim — ${escapeHtml(brandLabel)} — ${todayISO()}</title>
</head>
<body style="font-family: 'Noto Sans', 'Helvetica', sans-serif; color:#000; margin:0; padding:8mm;">
  <div style="text-align:center; margin-bottom:6px;">
    <div style="font-size:9px; font-weight:700; letter-spacing:1px;">DAMAGE CLAIM SUMMARY</div>
    <div style="font-size:20px; font-weight:800; letter-spacing:1px; margin-top:2px;">${STORE_NAME}</div>
    <div style="margin-top:3px;">
      <span style="border:2px solid #000; padding:2px 8px; font-size:9px; font-weight:700;">${STORE_SUBTITLE}</span>
    </div>
    <div style="font-size:9px; margin-top:3px;">${STORE_ADDRESS}</div>
    <div style="font-size:9px;">
      <strong>GSTIN:</strong> <span style="font-family:monospace;">${STORE_GSTIN}</span>
      &nbsp;·&nbsp;
      <strong>Mobile:</strong> ${STORE_MOBILE}
    </div>
  </div>

  <div style="display:flex; justify-content:space-between; font-size:10px; border:2px solid #000; padding:4px 6px; margin-bottom:6px;">
    <div><strong>Brand / Company:</strong> ${escapeHtml(brandLabel)}</div>
    <div><strong>Date Range:</strong> ${escapeHtml(dateRangeLabel)}</div>
    <div><strong>Generated:</strong> ${todayISO()}</div>
  </div>

  <h3 style="font-size:11px; margin:8px 0 3px 0;">1. Brand Summary</h3>
  <table style="width:100%; border-collapse:collapse; font-size:10px;">
    <thead>
      <tr style="background:#e5e7eb;">
        <th style="padding:4px 5px; border:1px solid #000; text-align:left;">Company / Brand</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Distinct SKUs</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Cust. Return Pcs</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Godown Pcs</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Total Claimable Pcs</th>
        <th style="padding:4px 5px; border:1px solid #000; text-align:right;">Claim Value (₹)</th>
      </tr>
    </thead>
    <tbody>
      ${summaryRows}
      <tr style="background:#e5e7eb; font-weight:700;">
        <td style="padding:4px 5px; border:1px solid #000;">TOTAL</td>
        <td style="padding:4px 5px; border:1px solid #000; text-align:right;">${totals.distinctSkus}</td>
        <td style="padding:4px 5px; border:1px solid #000; text-align:right; color:#b45309;">${formatNumber(totals.custReturnPcs, 0)}</td>
        <td style="padding:4px 5px; border:1px solid #000; text-align:right; color:#b91c1c;">${formatNumber(totals.godownPcs, 0)}</td>
        <td style="padding:4px 5px; border:1px solid #000; text-align:right;">${formatNumber(totals.totalPcs, 0)}</td>
        <td style="padding:4px 5px; border:1px solid #000; text-align:right; color:#b91c1c;">${formatINR(totals.claimValue)}</td>
      </tr>
    </tbody>
  </table>

  <h3 style="font-size:11px; margin:10px 0 3px 0;">2. Itemized SKU Breakdown</h3>
  <table style="width:100%; border-collapse:collapse; font-size:9.5px;">
    <thead>
      <tr style="background:#e5e7eb;">
        <th style="padding:3px 4px; border:1px solid #000; text-align:left;">Brand</th>
        <th style="padding:3px 4px; border:1px solid #000; text-align:left;">Product Name</th>
        <th style="padding:3px 4px; border:1px solid #000; text-align:center;">Packing</th>
        <th style="padding:3px 4px; border:1px solid #000; text-align:right;">Cust. Ret. Pcs</th>
        <th style="padding:3px 4px; border:1px solid #000; text-align:right;">Godown Pcs</th>
        <th style="padding:3px 4px; border:1px solid #000; text-align:right;">Total Pcs</th>
        <th style="padding:3px 4px; border:1px solid #000; text-align:right;">Purchase Rate</th>
        <th style="padding:3px 4px; border:1px solid #000; text-align:right;">Claim Value</th>
      </tr>
    </thead>
    <tbody>
      ${itemizedRows || '<tr><td colspan="8" style="padding:6px; text-align:center; border:1px solid #000;">No damage claims in the selected range.</td></tr>'}
    </tbody>
  </table>

  <div style="margin-top:18mm; display:flex; justify-content:space-between; font-size:10px;">
    <div style="text-align:center; width:45%;">
      <div style="border-top:1px solid #000; padding-top:2px;">Distributor / Authorised Signatory</div>
      <div style="font-size:8px; color:#555; margin-top:1px;">${STORE_NAME}</div>
    </div>
    <div style="text-align:center; width:45%;">
      <div style="border-top:1px solid #000; padding-top:2px;">Company Sales Officer / ASM</div>
      <div style="font-size:8px; color:#555; margin-top:1px;">Received &amp; Verified</div>
    </div>
  </div>
</body>
</html>`
}

function buildClaimCss(): string {
  return `
@page {
  size: A4 portrait;
  margin: 10mm;
}
@media print {
  body { padding: 0 !important; }
  table { page-break-inside: auto; }
  tr { page-break-inside: avoid; }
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

// ----------------------------------------------------------------------------
// Local helpers
// ----------------------------------------------------------------------------

function StatCard({
  label,
  value,
  sub,
  variant = 'default',
}: {
  label: string
  value: string
  sub?: string
  variant?: 'default' | 'success' | 'warning' | 'danger' | 'info'
}) {
  const styles = {
    default: 'border-border bg-card',
    success: 'border-emerald-200 bg-emerald-50',
    warning: 'border-amber-200 bg-amber-50',
    danger: 'border-red-200 bg-red-50',
    info: 'border-sky-200 bg-sky-50',
  }[variant]
  return (
    <div className={`rounded-md border p-3 ${styles}`}>
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="mt-0.5 text-base font-semibold lg:text-lg">{value}</div>
      {sub && <div className="text-[10px] text-muted-foreground">{sub}</div>}
    </div>
  )
}
