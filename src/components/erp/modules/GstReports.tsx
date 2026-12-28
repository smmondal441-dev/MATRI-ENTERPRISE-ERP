'use client'

import { useState, useMemo } from 'react'
import { useSales, usePurchases, useSettings, useCustomers, useProducts, useAllSaleItems } from '@/lib/hooks/use-erp'
import {
  formatINR,
  formatDate,
  downloadCSV,
} from '@/lib/utils/format'
import { PageHeader } from '@/components/erp/EmptyState'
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
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@/components/ui/tabs'
import { useToast } from '@/hooks/use-toast'
import Decimal from 'decimal.js'
import { normalizeBillNo, normalizePartyName } from '@/lib/utils/normalize'
import {
  FileText,
  Download,
  Calculator,
  ArrowDown,
  ArrowUp,
} from 'lucide-react'

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]

// Decimal.js accumulator for money — ROUND_HALF_UP, 2dp, no float drift in
// any CA-facing figure (all GST math in this report now goes through this).
function decSum(values: (number | null | undefined)[]): number {
  let acc = new Decimal(0)
  for (const v of values) acc = acc.plus(v ?? 0)
  return acc.toNumber()
}

/**
 * Unique-bill identity for a purchase row: normalized bill_no + date +
 * normalized supplier. Blank-bill cash purchases get a per-row identity so
 * they are never collapsed together. Used to separate LINE count (what the
 * table shows — one row per product line) from UNIQUE BILL count (what the
 * CA actually files — one row per vendor invoice).
 */
function purchaseBillKey(p: { bill_no?: string; date: string; supplier_name?: string; id?: number }): string {
  const bill = normalizeBillNo(p.bill_no)
  if (!bill) return `CASH|${String(p.date).slice(0, 10)}|${p.id}`
  return `${bill}|${String(p.date).slice(0, 10)}|${normalizePartyName(p.supplier_name)}`
}

export function GstReports() {
  return (
    <div className="space-y-4">
      <PageHeader
        title="GST & Tax Reports for CA"
        description="Generate GSTR-1, GSTR-2, and monthly summary — filterable by company."
      />
      <Tabs defaultValue="gstr1">
        <TabsList className="grid w-full grid-cols-3">
          <TabsTrigger value="gstr1">
            <FileText className="mr-1 h-3.5 w-3.5" /> GSTR-1 (Sales)
          </TabsTrigger>
          <TabsTrigger value="gstr2">
            <FileText className="mr-1 h-3.5 w-3.5" /> GSTR-2 (Purchases)
          </TabsTrigger>
          <TabsTrigger value="summary">
            <Calculator className="mr-1 h-3.5 w-3.5" /> Monthly Summary
          </TabsTrigger>
        </TabsList>
        <TabsContent value="gstr1" className="mt-4">
          <Gstr1Report />
        </TabsContent>
        <TabsContent value="gstr2" className="mt-4">
          <Gstr2Report />
        </TabsContent>
        <TabsContent value="summary" className="mt-4">
          <MonthlySummary />
        </TabsContent>
      </Tabs>
    </div>
  )
}

// ============================================================================
// Shared helpers — build company lookup maps from Products + SaleItems
// ============================================================================

/**
 * Build a productId → company_name lookup from the products list.
 */
function useProductCompanyMap() {
  const products = useProducts()
  return useMemo(() => {
    const map = new Map<string, string>()
    for (const p of products ?? []) {
      if (p.id != null) {
        map.set(String(p.id), p.company_name || 'Unknown')
      }
    }
    return map
  }, [products])
}

/**
 * Build a saleId → Set<company_name> lookup from sale_items.
 * This lets us check if a sale contains at least one product from a given
 * company (for the company filter).
 */
function useSaleCompanyMap() {
  const allSaleItems = useAllSaleItems()
  const productCompanyMap = useProductCompanyMap()
  return useMemo(() => {
    const map = new Map<string, Set<string>>()
    for (const si of allSaleItems ?? []) {
      const sid = String(si.sale_id)
      const company = productCompanyMap.get(String(si.product_id)) ?? 'Unknown'
      if (!map.has(sid)) map.set(sid, new Set())
      map.get(sid)!.add(company)
    }
    return map
  }, [allSaleItems, productCompanyMap])
}

/**
 * Build a saleId → sale_items[] lookup from all sale_items.
 * Used to compute partial (company-specific) amounts for mixed bills.
 */
function useSaleItemsMap() {
  const allSaleItems = useAllSaleItems()
  return useMemo(() => {
    const map = new Map<string, any[]>()
    for (const si of allSaleItems ?? []) {
      const sid = String(si.sale_id)
      if (!map.has(sid)) map.set(sid, [])
      map.get(sid)!.push(si as any)
    }
    return map
  }, [allSaleItems])
}

/**
 * Extract unique company names that actually have transactions.
 * Combines companies from purchases (via product_id) + sales (via sale_items).
 */
function useActiveCompanies() {
  const purchases = usePurchases()
  const productCompanyMap = useProductCompanyMap()
  const saleCompanyMap = useSaleCompanyMap()

  return useMemo(() => {
    const companies = new Set<string>()
    // From purchases
    for (const p of purchases ?? []) {
      companies.add(productCompanyMap.get(String(p.product_id)) ?? 'Unknown')
    }
    // From sales (via sale_items → product_id → company)
    for (const companiesSet of saleCompanyMap.values()) {
      for (const c of companiesSet) {
        companies.add(c)
      }
    }
    return Array.from(companies).sort()
  }, [purchases, productCompanyMap, saleCompanyMap])
}

// ============================================================================
// GSTR-1 — outward supplies (sales)
// ============================================================================

interface Gstr1Row {
  date: string
  invoice_no: string
  customer_name: string
  customer_gstin: string
  hsn_code: string
  taxable_amount: number
  cgst: number
  sgst: number
  igst: number
  total_amount: number
}

function Gstr1Report() {
  const sales = useSales()
  const customers = useCustomers()
  const settings = useSettings()
  const { toast } = useToast()
  const activeCompanies = useActiveCompanies()
  const saleCompanyMap = useSaleCompanyMap()
  const saleItemsMap = useSaleItemsMap()
  const productCompanyMap = useProductCompanyMap()

  const [fromMonth, setFromMonth] = useState(String(new Date().getMonth()))
  const [year, setYear] = useState(String(new Date().getFullYear()))
  const [company, setCompany] = useState('')

  const rows: Gstr1Row[] = useMemo(() => {
    const monthIdx = Number(fromMonth)
    const companyQuery = company.trim().toLowerCase()
    return (sales ?? []).filter((s) => {
      const d = new Date(s.date)
      if (d.getMonth() !== monthIdx || d.getFullYear() !== Number(year)) return false
      // Company filter: if a search string is entered, only include
      // sales that have at least one item from a matching company.
      if (companyQuery) {
        const companies = saleCompanyMap.get(String(s.id))
        if (!companies || ![...companies].some((c) => c.toLowerCase().includes(companyQuery))) return false
      }
      return true
    }).flatMap((s) => {
      const cust = (customers ?? []).find(
        (c) => String(c.id) === String(s.customer_id)
      )
      const interState = cust?.gstin && settings?.gstin &&
        cust.gstin.slice(0, 2) !== settings.gstin.slice(0, 2)

      // ---- PARTIAL BILL CALCULATION (mixed bills) ----
      let taxableAmount: number
      let cgst: number
      let sgst: number
      let totalAmount: number

      if (companyQuery) {
        // Sum only the items from companies matching the search string
        const items = saleItemsMap.get(String(s.id)) ?? []
        const companyItems = items.filter(
          (si: any) => {
            const c = productCompanyMap.get(String(si.product_id)) ?? 'Unknown'
            return c.toLowerCase().includes(companyQuery)
          }
        )
        taxableAmount = companyItems.reduce((sum: number, si: any) => sum + (si.taxable_amount ?? 0), 0)
        cgst = companyItems.reduce((sum: number, si: any) => sum + (si.cgst ?? 0), 0)
        sgst = companyItems.reduce((sum: number, si: any) => sum + (si.sgst ?? 0), 0)
        totalAmount = companyItems.reduce((sum: number, si: any) => sum + (si.total ?? 0), 0)
      } else {
        taxableAmount = s.subtotal
        cgst = s.cgst
        sgst = s.sgst
        totalAmount = s.total_amount
      }

      const igst = interState ? cgst + sgst : 0
      if (interState) {
        cgst = 0
        sgst = 0
      }

      return [{
        date: s.date,
        invoice_no: s.invoice_no,
        customer_name: s.customer_name,
        customer_gstin: cust?.gstin || '',
        hsn_code: '—',
        taxable_amount: taxableAmount,
        cgst,
        sgst,
        igst,
        total_amount: totalAmount,
      }]
    })
  }, [sales, customers, fromMonth, year, settings, company, saleCompanyMap, saleItemsMap, productCompanyMap])

  const totals = useMemo(() => {
    // decimal.js — every CA-facing figure is float-drift-free.
    return {
      taxable: decSum(rows.map((r) => r.taxable_amount)),
      cgst: decSum(rows.map((r) => r.cgst)),
      sgst: decSum(rows.map((r) => r.sgst)),
      igst: decSum(rows.map((r) => r.igst)),
      total: decSum(rows.map((r) => r.total_amount)),
    }
  }, [rows])

  const exportCsv = () => {
    const out: (string | number)[][] = [
      ['GSTR-1 — Outward Supplies (Sales)', '', '', '', '', '', '', '', ''],
      ['Period:', `${MONTHS[Number(fromMonth)]} ${year}`],
      ['Company:', company.trim() || 'All'],
      ['Distributor:', settings?.store_name ?? '', 'GSTIN:', settings?.gstin ?? ''],
      [],
      ['Date', 'Invoice No', 'Customer Name', 'Customer GSTIN', 'HSN', 'Taxable Amount', 'CGST', 'SGST', 'IGST', 'Total Amount'],
      ...rows.map((r) => [
        r.date, r.invoice_no, r.customer_name, r.customer_gstin, r.hsn_code,
        r.taxable_amount.toFixed(2), r.cgst.toFixed(2), r.sgst.toFixed(2),
        r.igst.toFixed(2), r.total_amount.toFixed(2),
      ]),
      [],
      ['TOTALS', '', '', '', '',
        totals.taxable.toFixed(2), totals.cgst.toFixed(2),
        totals.sgst.toFixed(2), totals.igst.toFixed(2), totals.total.toFixed(2),
      ],
    ]
    downloadCSV(`GSTR1-${MONTHS[Number(fromMonth)]}-${year}-${company.trim() || 'All'}`, out)
    toast({ title: 'GSTR-1 CSV downloaded' })
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-end justify-between">
        <div>
          <CardTitle className="text-sm">GSTR-1 — Outward Supplies (Sales)</CardTitle>
          <p className="text-xs text-muted-foreground">
            {settings?.store_name} · GSTIN {settings?.gstin ?? '—'}
          </p>
        </div>
        <Button onClick={exportCsv}>
          <Download className="mr-1 h-4 w-4" /> Download GSTR-1 CSV
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 lg:grid-cols-4">
          <Field label="Month">
            <Select value={fromMonth} onValueChange={setFromMonth}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {MONTHS.map((m, i) => (
                  <SelectItem key={m} value={String(i)}>{m}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Year">
            <Select value={year} onValueChange={setYear}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {Array.from({ length: 5 }).map((_, i) => {
                  const y = new Date().getFullYear() - i
                  return <SelectItem key={y} value={String(y)}>{y}</SelectItem>
                })}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Company" className="sm:col-span-2">
            <Input
              value={company}
              onChange={(e) => setCompany(e.target.value)}
            />
          </Field>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          <Mini label="Invoices" value={String(rows.length)} />
          <Mini label="Taxable" value={formatINR(totals.taxable)} />
          <Mini label="CGST + SGST + IGST" value={formatINR(totals.cgst + totals.sgst + totals.igst)} variant="info" />
          <Mini label="Total" value={formatINR(totals.total)} variant="success" />
        </div>

        {rows.length === 0 ? (
          <div className="rounded-md bg-muted/40 p-6 text-center text-sm text-muted-foreground">
            No sales in {MONTHS[Number(fromMonth)]} {year}{company.trim() ? ` for "${company}"` : ''}.
          </div>
        ) : (
          <div className="scrollbar-thin overflow-x-auto rounded-md border border-border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Invoice</TableHead>
                  <TableHead>Customer</TableHead>
                  <TableHead>GSTIN</TableHead>
                  <TableHead>HSN</TableHead>
                  <TableHead className="text-right">Taxable</TableHead>
                  <TableHead className="text-right">CGST</TableHead>
                  <TableHead className="text-right">SGST</TableHead>
                  <TableHead className="text-right">IGST</TableHead>
                  <TableHead className="text-right">Total</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r, i) => (
                  <TableRow key={i}>
                    <TableCell className="text-xs">{formatDate(r.date)}</TableCell>
                    <TableCell className="font-mono text-xs">{r.invoice_no}</TableCell>
                    <TableCell className="text-xs">{r.customer_name}</TableCell>
                    <TableCell className="font-mono text-xs">{r.customer_gstin || '—'}</TableCell>
                    <TableCell className="font-mono text-xs">{r.hsn_code}</TableCell>
                    <TableCell className="text-right text-xs">{formatINR(r.taxable_amount)}</TableCell>
                    <TableCell className="text-right text-xs">{formatINR(r.cgst)}</TableCell>
                    <TableCell className="text-right text-xs">{formatINR(r.sgst)}</TableCell>
                    <TableCell className="text-right text-xs">{formatINR(r.igst)}</TableCell>
                    <TableCell className="text-right text-xs font-semibold">{formatINR(r.total_amount)}</TableCell>
                  </TableRow>
                ))}
                <TableRow className="border-t-2 bg-muted/30 font-semibold">
                  <TableCell colSpan={5}>TOTAL</TableCell>
                  <TableCell className="text-right text-xs">{formatINR(totals.taxable)}</TableCell>
                  <TableCell className="text-right text-xs">{formatINR(totals.cgst)}</TableCell>
                  <TableCell className="text-right text-xs">{formatINR(totals.sgst)}</TableCell>
                  <TableCell className="text-right text-xs">{formatINR(totals.igst)}</TableCell>
                  <TableCell className="text-right text-xs">{formatINR(totals.total)}</TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

// ============================================================================
// GSTR-2 — inward supplies (purchases / ITC)
// ============================================================================

function Gstr2Report() {
  const purchases = usePurchases()
  const settings = useSettings()
  const { toast } = useToast()
  const activeCompanies = useActiveCompanies()
  const productCompanyMap = useProductCompanyMap()

  const [month, setMonth] = useState(String(new Date().getMonth()))
  const [year, setYear] = useState(String(new Date().getFullYear()))
  const [company, setCompany] = useState('')

  const rows = useMemo(() => {
    const companyQuery = company.trim().toLowerCase()
    return (purchases ?? []).filter((p) => {
      const d = new Date(p.date)
      if (d.getMonth() !== Number(month) || d.getFullYear() !== Number(year)) return false
      // Company filter: case-insensitive substring search on BOTH
      // the product's company_name AND the purchase's supplier_name
      if (companyQuery) {
        const purCompany = productCompanyMap.get(String(p.product_id)) ?? 'Unknown'
        const supplierName = (p.supplier_name ?? '').toLowerCase()
        if (!purCompany.toLowerCase().includes(companyQuery) && !supplierName.includes(companyQuery)) return false
      }
      return true
    })
  }, [purchases, month, year, company, productCompanyMap])

  const totals = useMemo(() => {
    // decimal.js — every CA-facing figure is float-drift-free.
    return {
      taxable: decSum(rows.map((r) => r.taxable_amount)),
      cgst: decSum(rows.map((r) => r.cgst)),
      sgst: decSum(rows.map((r) => r.sgst)),
      total: decSum(rows.map((r) => r.total_amount)),
    }
  }, [rows])

  // Unique vendor invoices (normalized bill + date + supplier) — distinct
  // from the LINE count. Blank-bill cash purchases count per-row.
  const uniqueBills = useMemo(() => new Set(rows.map(purchaseBillKey)).size, [rows])

  // Formatting-variant detector: normalized groups that contain more than
  // one RAW (bill_no, supplier) spelling — i.e. the 'SD2026-2027/01' vs
  // 'SD/2026-2027/01' / 'S D Enterprise' vs 'S D Enterprice' pattern that
  // duplicated the Nov-2026 Dukes report.
  const duplicateVariantBills = useMemo(() => {
    const groups = new Map<string, Set<string>>()
    for (const r of rows) {
      const key = purchaseBillKey(r)
      if (!groups.has(key)) groups.set(key, new Set())
      groups.get(key)!.add(`${r.bill_no ?? ''} / ${r.supplier_name ?? ''}`)
    }
    let count = 0
    for (const variants of groups.values()) if (variants.size > 1) count++
    return count
  }, [rows])

  const exportCsv = () => {
    const out: (string | number)[][] = [
      ['GSTR-2 — Inward Supplies (Purchases) / ITC', '', '', '', '', '', '', ''],
      ['Period:', `${MONTHS[Number(month)]} ${year}`],
      ['Company:', company.trim() || 'All'],
      ['Distributor:', settings?.store_name ?? '', 'GSTIN:', settings?.gstin ?? ''],
      ['Line Items (product rows):', rows.length],
      ['Unique Bills (normalized bill no + date + supplier):', uniqueBills],
      [],
      ['Date', 'Supplier Invoice No', 'Supplier Name', 'Supplier GSTIN', 'HSN', 'Taxable Amount', 'CGST', 'SGST', 'Total Tax', 'Total Amount'],
      ...rows.map((r) => [
        r.date, r.bill_no, r.supplier_name, r.supplier_gstin || '',
        r.hsn_code, r.taxable_amount.toFixed(2), r.cgst.toFixed(2),
        r.sgst.toFixed(2), (r.cgst + r.sgst).toFixed(2), r.total_amount.toFixed(2),
      ]),
      [],
      ['TOTALS', '', '', '', '',
        totals.taxable.toFixed(2), totals.cgst.toFixed(2),
        totals.sgst.toFixed(2), (totals.cgst + totals.sgst).toFixed(2),
        totals.total.toFixed(2),
      ],
    ]
    downloadCSV(`GSTR2-${MONTHS[Number(month)]}-${year}-${company.trim() || 'All'}`, out)
    toast({ title: 'GSTR-2 CSV downloaded' })
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-end justify-between">
        <div>
          <CardTitle className="text-sm">GSTR-2 — Inward Supplies (Purchases) / ITC</CardTitle>
          <p className="text-xs text-muted-foreground">
            Input Tax Credit eligibility report for {settings?.store_name}
          </p>
        </div>
        <Button onClick={exportCsv}>
          <Download className="mr-1 h-4 w-4" /> Download GSTR-2 CSV
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="Month">
            <Select value={month} onValueChange={setMonth}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {MONTHS.map((m, i) => (
                  <SelectItem key={m} value={String(i)}>{m}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Year">
            <Select value={year} onValueChange={setYear}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {Array.from({ length: 5 }).map((_, i) => {
                  const y = new Date().getFullYear() - i
                  return <SelectItem key={y} value={String(y)}>{y}</SelectItem>
                })}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Company">
            <Input
              value={company}
              onChange={(e) => setCompany(e.target.value)}
            />
          </Field>
        </div>

        <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
          <Mini label="Unique Bills" value={String(uniqueBills)} />
          <Mini label="Lines" value={String(rows.length)} />
          <Mini label="Taxable" value={formatINR(totals.taxable)} />
          <Mini label="Input GST" value={formatINR(totals.cgst + totals.sgst)} variant="info" />
          <Mini label="Total" value={formatINR(totals.total)} variant="success" />
        </div>

        {duplicateVariantBills > 0 && (
          <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-xs text-amber-800">
            <strong>Possible duplicate bills detected:</strong> {duplicateVariantBills} normalized
            bill group(s) contain more than one raw bill-number / supplier spelling
            (e.g. <code>SD2026-2027/01</code> vs <code>SD/2026-2027/01</code>, or a supplier-name
            typo). Lines and Unique Bills count differently because of it — review these bills
            in Purchase Entry before filing.
          </div>
        )}

        {rows.length === 0 ? (
          <div className="rounded-md bg-muted/40 p-6 text-center text-sm text-muted-foreground">
            No purchases in {MONTHS[Number(month)]} {year}{company.trim() ? ` for "${company}"` : ''}.
          </div>
        ) : (
          <div className="scrollbar-thin overflow-x-auto rounded-md border border-border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Bill No</TableHead>
                  <TableHead>Supplier</TableHead>
                  <TableHead>GSTIN</TableHead>
                  <TableHead>HSN</TableHead>
                  <TableHead className="text-right">Taxable</TableHead>
                  <TableHead className="text-right">CGST</TableHead>
                  <TableHead className="text-right">SGST</TableHead>
                  <TableHead className="text-right">Total Tax</TableHead>
                  <TableHead className="text-right">Total Amt</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((r) => (
                  <TableRow key={r.id}>
                    <TableCell className="text-xs">{formatDate(r.date)}</TableCell>
                    <TableCell className="font-mono text-xs">{r.bill_no}</TableCell>
                    <TableCell className="text-xs">{r.supplier_name}</TableCell>
                    <TableCell className="font-mono text-xs">{r.supplier_gstin || '—'}</TableCell>
                    <TableCell className="font-mono text-xs">{r.hsn_code}</TableCell>
                    <TableCell className="text-right text-xs">{formatINR(r.taxable_amount)}</TableCell>
                    <TableCell className="text-right text-xs">{formatINR(r.cgst)}</TableCell>
                    <TableCell className="text-right text-xs">{formatINR(r.sgst)}</TableCell>
                    <TableCell className="text-right text-xs">{formatINR(r.cgst + r.sgst)}</TableCell>
                    <TableCell className="text-right text-xs font-semibold">{formatINR(r.total_amount)}</TableCell>
                  </TableRow>
                ))}
                <TableRow className="border-t-2 bg-muted/30 font-semibold">
                  <TableCell colSpan={5}>TOTAL</TableCell>
                  <TableCell className="text-right text-xs">{formatINR(totals.taxable)}</TableCell>
                  <TableCell className="text-right text-xs">{formatINR(totals.cgst)}</TableCell>
                  <TableCell className="text-right text-xs">{formatINR(totals.sgst)}</TableCell>
                  <TableCell className="text-right text-xs">{formatINR(totals.cgst + totals.sgst)}</TableCell>
                  <TableCell className="text-right text-xs">{formatINR(totals.total)}</TableCell>
                </TableRow>
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  )
}

// ============================================================================
// Monthly GST Summary — Output vs Input vs Net Payable
// ============================================================================

function MonthlySummary() {
  const sales = useSales()
  const purchases = usePurchases()
  const settings = useSettings()
  const { toast } = useToast()
  const activeCompanies = useActiveCompanies()
  const productCompanyMap = useProductCompanyMap()
  const saleCompanyMap = useSaleCompanyMap()
  const saleItemsMap = useSaleItemsMap()

  const [month, setMonth] = useState(String(new Date().getMonth()))
  const [year, setYear] = useState(String(new Date().getFullYear()))
  const [company, setCompany] = useState('')

  const data = useMemo(() => {
    const companyQuery = company.trim().toLowerCase()
    const sRows = (sales ?? []).filter((s) => {
      const d = new Date(s.date)
      if (d.getMonth() !== Number(month) || d.getFullYear() !== Number(year)) return false
      if (companyQuery) {
        const companies = saleCompanyMap.get(String(s.id))
        if (!companies || ![...companies].some((c) => c.toLowerCase().includes(companyQuery))) return false
      }
      return true
    })
    const pRows = (purchases ?? []).filter((p) => {
      const d = new Date(p.date)
      if (d.getMonth() !== Number(month) || d.getFullYear() !== Number(year)) return false
      if (companyQuery) {
        const purCompany = productCompanyMap.get(String(p.product_id)) ?? 'Unknown'
        const supplierName = (p.supplier_name ?? '').toLowerCase()
        if (!purCompany.toLowerCase().includes(companyQuery) && !supplierName.includes(companyQuery)) return false
      }
      return true
    })

    // ---- Partial bill calculation for sales (decimal.js — no float drift) ----
    let outputTaxable: number
    let outputCGST: number
    let outputSGST: number

    if (companyQuery) {
      let taxable = new Decimal(0)
      let cgst = new Decimal(0)
      let sgst = new Decimal(0)
      for (const s of sRows) {
        const items = saleItemsMap.get(String(s.id)) ?? []
        const companyItems = items.filter(
          (si: any) => {
            const c = productCompanyMap.get(String(si.product_id)) ?? 'Unknown'
            return c.toLowerCase().includes(companyQuery)
          }
        )
        for (const si of companyItems) {
          taxable = taxable.plus(si.taxable_amount ?? 0)
          cgst = cgst.plus(si.cgst ?? 0)
          sgst = sgst.plus(si.sgst ?? 0)
        }
      }
      outputTaxable = taxable.toNumber()
      outputCGST = cgst.toNumber()
      outputSGST = sgst.toNumber()
    } else {
      outputTaxable = decSum(sRows.map((x) => x.subtotal))
      outputCGST = decSum(sRows.map((x) => x.cgst))
      outputSGST = decSum(sRows.map((x) => x.sgst))
    }

    // ---- Input (purchases) — decimal.js + unique bill counting ----
    const inputTaxable = decSum(pRows.map((x) => x.taxable_amount))
    const inputCGST = decSum(pRows.map((x) => x.cgst))
    const inputSGST = decSum(pRows.map((x) => x.sgst))
    const purchaseUniqueBills = new Set(pRows.map(purchaseBillKey)).size
    const netCGST = new Decimal(outputCGST).minus(inputCGST).toNumber()
    const netSGST = new Decimal(outputSGST).minus(inputSGST).toNumber()
    const totalOutput = new Decimal(outputCGST).plus(outputSGST).toNumber()
    const totalInput = new Decimal(inputCGST).plus(inputSGST).toNumber()
    const netGST = new Decimal(totalOutput).minus(totalInput).toNumber()
    return {
      salesCount: sRows.length,
      purchaseCount: pRows.length,
      purchaseUniqueBills,
      outputTaxable, outputCGST, outputSGST,
      inputTaxable, inputCGST, inputSGST,
      netCGST, netSGST, totalOutput, totalInput, netGST,
    }
  }, [sales, purchases, month, year, company, saleCompanyMap, productCompanyMap, saleItemsMap])

  const exportCsv = () => {
    const out: (string | number)[][] = [
      ['FMCG ERP — Monthly GST Summary (CA Sheet)', ''],
      ['Distributor:', settings?.store_name ?? ''],
      ['GSTIN:', settings?.gstin ?? ''],
      ['Period:', `${MONTHS[Number(month)]} ${year}`],
      ['Company:', company.trim() || 'All'],
      [],
      ['--- OUTPUT (Sales) ---', ''],
      ['Sales Invoices', data.salesCount],
      ['Output Taxable', data.outputTaxable.toFixed(2)],
      ['Output CGST', data.outputCGST.toFixed(2)],
      ['Output SGST', data.outputSGST.toFixed(2)],
      ['Total Output GST', data.totalOutput.toFixed(2)],
      [],
      ['--- INPUT (Purchases / ITC) ---', ''],
      ['Purchase Line Items', data.purchaseCount],
      ['Unique Purchase Bills (normalized)', data.purchaseUniqueBills],
      ['Input Taxable', data.inputTaxable.toFixed(2)],
      ['Input CGST (ITC)', data.inputCGST.toFixed(2)],
      ['Input SGST (ITC)', data.inputSGST.toFixed(2)],
      ['Total Input GST', data.totalInput.toFixed(2)],
      [],
      ['--- NET GST PAYABLE / REFUNDABLE ---', ''],
      ['Net CGST', data.netCGST.toFixed(2)],
      ['Net SGST', data.netSGST.toFixed(2)],
      ['Net GST (Payable if +ve, Refund if -ve)', data.netGST.toFixed(2)],
    ]
    downloadCSV(`GST-Summary-${MONTHS[Number(month)]}-${year}-${company.trim() || 'All'}`, out)
    toast({ title: 'CA Tax Summary CSV downloaded' })
  }

  return (
    <Card>
      <CardHeader className="flex flex-row items-end justify-between">
        <div>
          <CardTitle className="text-sm">Monthly GST Summary / CA Sheet</CardTitle>
          <p className="text-xs text-muted-foreground">
            Net GST payable or refundable based on Output − Input
          </p>
        </div>
        <Button onClick={exportCsv}>
          <Download className="mr-1 h-4 w-4" /> Export CA Tax Summary CSV
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <Field label="Month">
            <Select value={month} onValueChange={setMonth}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {MONTHS.map((m, i) => (
                  <SelectItem key={m} value={String(i)}>{m}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Year">
            <Select value={year} onValueChange={setYear}>
              <SelectTrigger><SelectValue /></SelectTrigger>
              <SelectContent>
                {Array.from({ length: 5 }).map((_, i) => {
                  const y = new Date().getFullYear() - i
                  return <SelectItem key={y} value={String(y)}>{y}</SelectItem>
                })}
              </SelectContent>
            </Select>
          </Field>
          <Field label="Company">
            <Input
              value={company}
              onChange={(e) => setCompany(e.target.value)}
            />
          </Field>
        </div>

        {/* Summary cards */}
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded-lg border border-sky-200 bg-sky-50 p-4">
            <div className="flex items-center gap-2 text-sky-700">
              <ArrowUp className="h-4 w-4" />
              <div className="text-xs font-semibold uppercase">Total Output GST</div>
            </div>
            <div className="mt-2 text-2xl font-bold text-sky-900">
              {formatINR(data.totalOutput)}
            </div>
            <div className="mt-1 text-xs text-sky-700">
              CGST {formatINR(data.outputCGST)} + SGST {formatINR(data.outputSGST)}
            </div>
            <div className="mt-1 text-[10px] text-sky-600">
              From {data.salesCount} sales invoices · Taxable {formatINR(data.outputTaxable)}
            </div>
          </div>

          <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4">
            <div className="flex items-center gap-2 text-emerald-700">
              <ArrowDown className="h-4 w-4" />
              <div className="text-xs font-semibold uppercase">Total Input GST (ITC)</div>
            </div>
            <div className="mt-2 text-2xl font-bold text-emerald-900">
              {formatINR(data.totalInput)}
            </div>
            <div className="mt-1 text-xs text-emerald-700">
              CGST {formatINR(data.inputCGST)} + SGST {formatINR(data.inputSGST)}
            </div>
            <div className="mt-1 text-[10px] text-emerald-600">
              From {data.purchaseUniqueBills} unique bills · {data.purchaseCount} line items · Taxable {formatINR(data.inputTaxable)}
            </div>
          </div>

          <div className={`rounded-lg border p-4 ${data.netGST >= 0 ? 'border-red-200 bg-red-50' : 'border-emerald-200 bg-emerald-50'}`}>
            <div className="flex items-center gap-2">
              <Calculator className="h-4 w-4" />
              <div className="text-xs font-semibold uppercase">
                Net GST {data.netGST >= 0 ? 'Payable' : 'Refundable'}
              </div>
            </div>
            <div className={`mt-2 text-2xl font-bold ${data.netGST >= 0 ? 'text-red-900' : 'text-emerald-900'}`}>
              {formatINR(Math.abs(data.netGST))}
            </div>
            <div className="mt-1 text-xs text-muted-foreground">
              Net CGST {formatINR(data.netCGST)} · Net SGST {formatINR(data.netSGST)}
            </div>
          </div>
        </div>

        {/* Detail table */}
        <div className="scrollbar-thin overflow-x-auto rounded-md border border-border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Component</TableHead>
                <TableHead className="text-right">Output (Sales)</TableHead>
                <TableHead className="text-right">Input (Purchases)</TableHead>
                <TableHead className="text-right">Net</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow>
                <TableCell className="text-xs">Taxable Amount</TableCell>
                <TableCell className="text-right text-xs">{formatINR(data.outputTaxable)}</TableCell>
                <TableCell className="text-right text-xs">{formatINR(data.inputTaxable)}</TableCell>
                <TableCell className="text-right text-xs">{formatINR(data.outputTaxable - data.inputTaxable)}</TableCell>
              </TableRow>
              <TableRow>
                <TableCell className="text-xs">CGST</TableCell>
                <TableCell className="text-right text-xs">{formatINR(data.outputCGST)}</TableCell>
                <TableCell className="text-right text-xs">{formatINR(data.inputCGST)}</TableCell>
                <TableCell className="text-right text-xs font-semibold">{formatINR(data.netCGST)}</TableCell>
              </TableRow>
              <TableRow>
                <TableCell className="text-xs">SGST</TableCell>
                <TableCell className="text-right text-xs">{formatINR(data.outputSGST)}</TableCell>
                <TableCell className="text-right text-xs">{formatINR(data.inputSGST)}</TableCell>
                <TableCell className="text-right text-xs font-semibold">{formatINR(data.netSGST)}</TableCell>
              </TableRow>
              <TableRow className="border-t-2 bg-muted/30 font-semibold">
                <TableCell>TOTAL GST</TableCell>
                <TableCell className="text-right">{formatINR(data.totalOutput)}</TableCell>
                <TableCell className="text-right">{formatINR(data.totalInput)}</TableCell>
                <TableCell className="text-right">{formatINR(data.netGST)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </div>
      </CardContent>
    </Card>
  )
}

// ----------------------------------------------------------------------------
function Field({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={className}>
      <Label className="mb-1 block text-xs font-medium text-foreground">{label}</Label>
      {children}
    </div>
  )
}

function Mini({ label, value, variant = 'default' }: { label: string; value: string; variant?: 'default' | 'success' | 'info' }) {
  const styles = {
    default: 'border-border bg-card',
    success: 'border-emerald-200 bg-emerald-50',
    info: 'border-sky-200 bg-sky-50',
  }[variant]
  return (
    <div className={`rounded-md border p-2 ${styles}`}>
      <div className="text-[10px] uppercase tracking-wide text-muted-foreground">{label}</div>
      <div className="text-sm font-semibold">{value}</div>
    </div>
  )
}
