'use client'

import { useState, useMemo, useEffect } from 'react'
import { useProducts, useCustomers, useSettings } from '@/lib/hooks/use-erp'
import {
  SaleService,
  getPurchaseRatePerPiece,
  getSellingRatePerPiece,
  getProfitPerPiece,
  type SaleDraft,
  type SaleDraftItem,
} from '@/lib/services/repository'
import {
  formatINR,
  formatNumber,
  amountToWords,
  todayISO,
  formatDate,
} from '@/lib/utils/format'
import { PageHeader } from '@/components/erp/EmptyState'
import { Combobox } from '@/components/erp/Combobox'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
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
  Plus,
  Trash2,
  Printer,
  Receipt,
  Save,
  RotateCcw,
  X,
} from 'lucide-react'
import type { Product, Sale, Customer } from '@/lib/db/dexie'

interface CartLine {
  uid: string
  product: Product
  qtyPcs: number
  // Loose-product billing unit (Kg or Gm). Only set when product.is_loose.
  // The user enters qty in this unit; the cart math converts to the product's
  // base_unit (e.g. 200 Gm → 0.2 Kg) before computing taxable amount.
  billingUnit?: string
}

// Billing units available for loose products at POS. The product's base_unit
// is always the source of truth for stock math; billingUnit is just the UI's
// display/entry unit which gets converted to base_unit before computation.
const LOOSE_BILLING_UNITS = ['Kg', 'Gm']

/**
 * Convert a qty entered in `billingUnit` to the product's base_unit.
 * Only handles weight conversions (Kg ↔ Gm). For loose products where
 * billingUnit === base_unit, returns qty unchanged.
 */
function toBaseUnit(qty: number, billingUnit: string, baseUnit: string): number {
  if (billingUnit === baseUnit) return qty
  // Gm → Kg
  if (billingUnit === 'Gm' && baseUnit === 'Kg') return qty / 1000
  // Kg → Gm
  if (billingUnit === 'Kg' && baseUnit === 'Gm') return qty * 1000
  return qty // fallback: no conversion
}

/**
 * Inverse of toBaseUnit — convert a base_unit qty to the display/billing unit.
 * Used when the user switches the billing unit dropdown (e.g. 2 Kg → 2000 Gm
 * so the displayed qty represents the same physical quantity).
 */
function toDisplayUnit(baseQty: number, displayUnit: string, baseUnit: string): number {
  if (displayUnit === baseUnit) return baseQty
  // Kg base → Gm display
  if (displayUnit === 'Gm' && baseUnit === 'Kg') return baseQty * 1000
  // Gm base → Kg display
  if (displayUnit === 'Kg' && baseUnit === 'Gm') return baseQty / 1000
  return baseQty // fallback: no conversion
}

export function SalesBill() {
  const products = useProducts()
  const customers = useCustomers()
  const settings = useSettings()
  const { toast } = useToast()

  const [invoiceNo, setInvoiceNo] = useState('')
  const [date, setDate] = useState(todayISO())
  const [customerId, setCustomerId] = useState<string>('')
  const [paymentMode, setPaymentMode] = useState<'Cash' | 'Credit'>('Cash')
  const [cart, setCart] = useState<CartLine[]>([])
  const [lastSavedSale, setLastSavedSale] = useState<
    | { sale: Sale; items: SaleDraftItem[] }
    | null
  >(null)
  const [printOpen, setPrintOpen] = useState(false)

  // v6 — Manual GST control.
  // applyGst=false → CGST & SGST = 0, Grand Total = Subtotal.
  // When true, the per-item gst_percent from the Product Master is used by
  // default; the user can override it with `customGstPercent` (applies to all
  // items uniformly). Leave `customGstPercent` empty to use per-product rates.
  const [applyGst, setApplyGst] = useState(false)
  const [useCustomGstPercent, setUseCustomGstPercent] = useState(false)
  const [customGstPercent, setCustomGstPercent] = useState<number>(5)

  // Generate next invoice number on load
  useEffect(() => {
    ;(async () => {
      if (!invoiceNo) {
        const next = await SaleService.nextInvoiceNo(settings?.invoice_prefix || 'INV')
        setInvoiceNo(next)
      }
    })()
  }, [settings, invoiceNo])

  const customer = (customers ?? []).find((c) => String(c.id) === customerId)

  // Per-item live computation — v4 per-piece pricing model + v6 manual GST.
  // For loose products, the user-entered qty (in billingUnit) is converted to
  // the product's base_unit (e.g. 200 Gm → 0.2 Kg) before computing the
  // taxable amount. The stored quantity_pcs is always in base_unit.
  const computedItems: SaleDraftItem[] = useMemo(() => {
    return cart.map((line) => {
      const p = line.product
      const sellingRatePerPiece = getSellingRatePerPiece(p)
      const purchaseRatePerPiece = getPurchaseRatePerPiece(p)
      const profitPerPiece = sellingRatePerPiece - purchaseRatePerPiece
      // Loose: convert billingUnit qty → base_unit qty. Packaged: qtyPcs is
      // already in base_unit (Pcs), no conversion needed.
      const effectiveQty =
        p.is_loose && line.billingUnit
          ? toBaseUnit(line.qtyPcs, line.billingUnit, p.base_unit)
          : line.qtyPcs
      const taxable = sellingRatePerPiece * effectiveQty

      // v6 — GST resolution per line item:
      //   - If applyGst is false → gst_percent = 0, CGST = 0, SGST = 0
      //   - Else if useCustomGstPercent is true → use the global override
      //   - Else → use the product's own gst_percent
      let lineGstPercent = 0
      if (applyGst) {
        lineGstPercent = useCustomGstPercent
          ? Number(customGstPercent) || 0
          : p.gst_percent
      }
      const cgst = (taxable * (lineGstPercent / 2)) / 100
      const sgst = (taxable * (lineGstPercent / 2)) / 100
      const total = taxable + cgst + sgst

      const itemProfit = profitPerPiece * effectiveQty
      const margin = total > 0 ? (itemProfit / total) * 100 : 0
      return {
        product_id: p.id!,
        product_name: p.name,
        product_sku: p.sku,
        hsn_code: p.hsn_code,
        quantity_pcs: effectiveQty, // always in base_unit (Pcs or Kg)
        rate: sellingRatePerPiece,
        gst_percent: lineGstPercent,
        taxable_amount: taxable,
        cgst,
        sgst,
        total,
        purchase_rate: purchaseRatePerPiece,
        item_profit: itemProfit,
        item_margin_percent: margin,
      }
    })
  }, [cart, applyGst, useCustomGstPercent, customGstPercent])

  const totals = useMemo(() => {
    const subtotal = computedItems.reduce((s, i) => s + i.taxable_amount, 0)
    const cgst = computedItems.reduce((s, i) => s + i.cgst, 0)
    const sgst = computedItems.reduce((s, i) => s + i.sgst, 0)
    const total = computedItems.reduce((s, i) => s + i.total, 0)
    const profit = computedItems.reduce((s, i) => s + i.item_profit, 0)
    const qty = computedItems.reduce((s, i) => s + i.quantity_pcs, 0)
    const margin = total > 0 ? (profit / total) * 100 : 0
    return { subtotal, cgst, sgst, total, profit, margin, qty }
  }, [computedItems])

  const addProductToCart = (productId: string) => {
    const prod = (products ?? []).find((p) => String(p.id) === productId)
    if (!prod) return
    // Safe ID comparison — prod.id can be a number (Dexie auto-increment) or a
    // BigInt-stringified value pulled from Turso. Coerce both sides so the
    // existing-cart lookup never misses a match.
    const prodIdStr = String(prod.id)
    setCart((prev) => {
      const existing = prev.find((l) => String(l.product.id) === prodIdStr)
      if (existing) {
        return prev.map((l) =>
          String(l.product.id) === prodIdStr ? { ...l, qtyPcs: l.qtyPcs + 1 } : l
        )
      }
      // Loose products default to billingUnit = product's base_unit (usually Kg).
      // The user can switch to Gm via the cart dropdown if selling small qty.
      const billingUnit = prod.is_loose ? (prod.base_unit || 'Kg') : undefined
      return [
        ...prev,
        {
          uid: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          product: prod,
          qtyPcs: prod.is_loose ? 1 : 1, // start at 1 (Pcs or Kg)
          billingUnit,
        },
      ]
    })
  }

  const updateQty = (uid: string, qty: number) => {
    setCart((prev) =>
      prev.map((l) => (l.uid === uid ? { ...l, qtyPcs: Math.max(0, qty) } : l))
    )
  }

  // Update the billing unit for a loose-product cart line. Converts the
  // existing qty so the displayed value stays consistent (e.g. switching
  // 2 Kg → 2000 Gm so the user sees the same physical quantity).
  const updateBillingUnit = (uid: string, newUnit: string) => {
    setCart((prev) =>
      prev.map((l) => {
        if (l.uid !== uid || !l.product.is_loose) return l
        const oldUnit = l.billingUnit ?? l.product.base_unit
        // Convert current qty from oldUnit → newUnit so the displayed value
        // represents the same physical quantity.
        const baseQty = toBaseUnit(l.qtyPcs, oldUnit, l.product.base_unit)
        const newDisplayQty = toDisplayUnit(baseQty, newUnit, l.product.base_unit)
        return { ...l, billingUnit: newUnit, qtyPcs: newDisplayQty }
      })
    )
  }

  const removeLine = (uid: string) => {
    setCart((prev) => prev.filter((l) => l.uid !== uid))
  }

  const resetForm = async () => {
    setCart([])
    setCustomerId('')
    setPaymentMode('Cash')
    setDate(todayISO())
    setApplyGst(false)
    setUseCustomGstPercent(false)
    setCustomGstPercent(5)
    const next = await SaleService.nextInvoiceNo(settings?.invoice_prefix || 'INV')
    setInvoiceNo(next)
  }

  const saveAndPrint = async () => {
    if (!customer) {
      toast({
        title: 'Customer required',
        description: 'Select a customer before saving the bill.',
        variant: 'destructive',
      })
      return
    }
    if (cart.length === 0) {
      toast({
        title: 'Empty cart',
        description: 'Add at least one product.',
        variant: 'destructive',
      })
      return
    }
    try {
      const draft: SaleDraft = {
        invoice_no: invoiceNo,
        date,
        customer_id: customer.id!,
        customer_name: customer.name,
        payment_mode: paymentMode,
        subtotal: totals.subtotal,
        cgst: totals.cgst,
        sgst: totals.sgst,
        total_amount: totals.total,
        total_profit: totals.profit,
        total_margin_percent: totals.margin,
        items: computedItems,
      }
      const saleId = await SaleService.create(draft)
      const saved = await SaleService.get(saleId)
      if (saved) {
        setLastSavedSale({
          sale: saved.sale,
          items: draft.items,
        })
        setPrintOpen(true)
        toast({
          title: 'Bill saved & printed',
          description: `${invoiceNo} · ${formatINR(totals.total)}`,
        })
        // Reset & prep next invoice
        await resetForm()
      }
    } catch (e) {
      toast({ title: 'Save failed', description: String(e), variant: 'destructive' })
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Sales Bill (POS / Billing)"
        description="Add products to cart, see live profit & GST, then save & print invoice."
      />

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3 items-stretch">
        {/* Left: form + items */}
        <div className="flex flex-col gap-4 lg:col-span-2">
          <Card>
            <CardContent className="p-3.5">
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                <Field label="Invoice No">
                  <Input value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} className="font-mono text-xs" />
                </Field>
                <Field label="Date">
                  <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
                </Field>
                <Field label="Customer *" className="sm:col-span-2">
                  <Combobox<Customer>
                    items={customers ?? []}
                    value={customerId}
                    onValueChange={setCustomerId}
                    getItemValue={(c) => String(c.id)}
                    getItemLabel={(c) => `${c.customer_id} · ${c.name} (${c.route_area})`}
                    filterFn={(c, q) =>
                      c.name.toLowerCase().includes(q) ||
                      c.customer_id.toLowerCase().includes(q) ||
                      c.route_area.toLowerCase().includes(q) ||
                      (c.phone || '').toLowerCase().includes(q)
                    }

                    searchPlaceholder="Search customer..."
                    emptyText="No customer matches your search."
                    renderItem={(c) => (
                      <div className="flex flex-col leading-tight">
                        <span className="font-medium">{c.name}</span>
                        <span className="text-[11px] text-muted-foreground">
                          {c.customer_id} · {c.route_area}
                          {c.phone ? ` · ${c.phone}` : ''}
                        </span>
                      </div>
                    )}
                  />
                </Field>
              </div>

              <div className="mt-2.5">
                <Field label="Add Product to Cart">
                  <Combobox<Product>
                    items={products ?? []}
                    value=""
                    onValueChange={(v) => {
                      if (v) addProductToCart(v)
                    }}
                    getItemValue={(p) => String(p.id)}
                    getItemLabel={(p) =>
                      `${p.sku} · ${p.name} — Sell ${formatINR(getSellingRatePerPiece(p))}/Pcs · Margin ${formatINR(getProfitPerPiece(p))}/Pcs`
                    }
                    filterFn={(p, q) =>
                      p.name.toLowerCase().includes(q) ||
                      p.sku.toLowerCase().includes(q) ||
                      p.company_name.toLowerCase().includes(q) ||
                      p.hsn_code.toLowerCase().includes(q)
                    }

                    searchPlaceholder="Search by name / SKU / company / HSN..."
                    emptyText="No product matches your search."
                    renderItem={(p) => (
                      <div className="flex w-full items-center justify-between gap-2 leading-tight">
                        <div className="min-w-0 flex-1">
                          <div className="truncate font-medium">{p.name}</div>
                          <div className="text-[11px] text-muted-foreground">
                            {p.sku} · Stock {formatNumber(p.opening_stock_pcs, 0)} {p.base_unit}
                          </div>
                        </div>
                        <div className="shrink-0 text-right text-[11px]">
                          <div className="font-semibold text-emerald-700">
                            Sell {formatINR(getSellingRatePerPiece(p))}/{p.base_unit}
                          </div>
                          <div className="text-muted-foreground">
                            Margin {formatINR(getProfitPerPiece(p))}/{p.base_unit}
                          </div>
                        </div>
                      </div>
                    )}
                  />
                </Field>
              </div>
            </CardContent>
          </Card>

          <Card className="flex-1 flex flex-col">
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">Bill Items</CardTitle>
            </CardHeader>
            <CardContent className="flex-1 p-0">
              {cart.length === 0 ? (
                <div className="p-4 text-center text-sm text-muted-foreground">
                  <Receipt className="mx-auto mb-1.5 h-7 w-7 opacity-40" />
                  Cart is empty. Add products above to start billing.
                </div>
              ) : (
                <div className="scrollbar-thin overflow-auto" style={{ maxHeight: 'calc(100vh - 275px)' }}>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Product</TableHead>
                        <TableHead className="text-right">Qty</TableHead>
                        <TableHead className="text-right">Sell</TableHead>
                        <TableHead className="text-right">Buy</TableHead>
                        <TableHead className="text-right">Profit/Unit</TableHead>
                        <TableHead className="text-right">GST%</TableHead>
                        <TableHead className="text-right">Taxable</TableHead>
                        <TableHead className="text-right">CGST</TableHead>
                        <TableHead className="text-right">SGST</TableHead>
                        <TableHead className="text-right">Total</TableHead>
                        <TableHead className="text-right">Line Profit</TableHead>
                        <TableHead></TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {computedItems.map((item, idx) => {
                        const line = cart[idx]
                        const profitPerPcs = item.rate - item.purchase_rate
                        return (
                          <TableRow key={line.uid}>
                            <TableCell>
                              <div className="text-sm font-medium">{item.product_name}</div>
                              <div className="font-mono text-[10px] text-muted-foreground">
                                {item.product_sku} · HSN {item.hsn_code}
                              </div>
                            </TableCell>
                            <TableCell className="text-right">
                              {/* Loose products: qty input + billing-unit dropdown. */}
                              {/* Packaged products: qty input only (Pcs). */}
                              <div className="flex items-center justify-end gap-1">
                                <Input
                                  type="number"
                                  min={0}
                                  step={line.product.is_loose ? '0.001' : '1'}
                                  value={line.qtyPcs}
                                  onChange={(e) => updateQty(line.uid, Number(e.target.value))}
                                  className="h-8 w-20 text-right text-xs"
                                />
                                {line.product.is_loose ? (
                                  <Select
                                    value={line.billingUnit ?? line.product.base_unit}
                                    onValueChange={(v) => updateBillingUnit(line.uid, v)}
                                  >
                                    <SelectTrigger className="h-8 w-16 text-xs">
                                      <SelectValue />
                                    </SelectTrigger>
                                    <SelectContent>
                                      {LOOSE_BILLING_UNITS.map((u) => (
                                        <SelectItem key={u} value={u}>
                                          {u}
                                        </SelectItem>
                                      ))}
                                    </SelectContent>
                                  </Select>
                                ) : (
                                  <span className="text-xs text-muted-foreground">{line.product.base_unit}</span>
                                )}
                              </div>
                            </TableCell>
                            <TableCell className="text-right text-xs font-medium">
                              {formatINR(item.rate)}
                              <div className="text-[10px] text-muted-foreground">
                                /{line.product.base_unit}
                              </div>
                            </TableCell>
                            <TableCell className="text-right text-xs text-muted-foreground">
                              {formatINR(item.purchase_rate)}
                            </TableCell>
                            <TableCell className="text-right text-xs">
                              <span className={profitPerPcs >= 0 ? 'font-semibold text-emerald-700' : 'font-semibold text-red-700'}>
                                {formatINR(profitPerPcs)}
                              </span>
                              <div className="text-[10px] text-muted-foreground">
                                {/* Loose: show qty in billingUnit + converted base qty. */}
                                {/* Packaged: show qty in Pcs. */}
                                {line.product.is_loose
                                  ? `× ${line.qtyPcs} ${line.billingUnit ?? line.product.base_unit}`
                                  : `× ${line.qtyPcs} ${line.product.base_unit}`}
                              </div>
                            </TableCell>
                            <TableCell className="text-right text-xs">
                              {item.gst_percent > 0 ? `${item.gst_percent}%` : '—'}
                            </TableCell>
                            <TableCell className="text-right text-xs">{formatINR(item.taxable_amount)}</TableCell>
                            <TableCell className="text-right text-xs">{item.cgst > 0 ? formatINR(item.cgst) : '—'}</TableCell>
                            <TableCell className="text-right text-xs">{item.sgst > 0 ? formatINR(item.sgst) : '—'}</TableCell>
                            <TableCell className="text-right text-xs font-semibold">{formatINR(item.total)}</TableCell>
                            <TableCell className="text-right text-xs">
                              <span className={item.item_profit >= 0 ? 'text-emerald-600' : 'text-red-600'}>
                                {formatINR(item.item_profit)}
                              </span>
                              <div className="text-[10px] text-muted-foreground">
                                {formatNumber(item.item_margin_percent, 1)}%
                              </div>
                            </TableCell>
                            <TableCell>
                              <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" onClick={() => removeLine(line.uid)}>
                                <X className="h-3.5 w-3.5" />
                              </Button>
                            </TableCell>
                          </TableRow>
                        )
                      })}
                    </TableBody>
                  </Table>
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        {/* Right: compact billing controls + summary + actions */}
        <div className="space-y-3">
          {/* ---- Merged Billing Controls card (Payment Mode + GST) ---- */}
          <Card>
            <CardContent className="p-3 space-y-2.5">
              {/* Row 1: Payment Mode (left) + Apply GST (right) */}
              <div className="grid grid-cols-2 gap-2.5 items-center">
                {/* Payment Mode */}
                <div>
                  <div className="mb-1 text-xs font-medium text-muted-foreground">Payment Mode</div>
                  <Select value={paymentMode} onValueChange={(v: 'Cash' | 'Credit') => setPaymentMode(v)}>
                    <SelectTrigger className="h-8 text-xs">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="Cash">Cash</SelectItem>
                      <SelectItem value="Credit">Credit (Due)</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {/* Apply GST */}
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-medium text-muted-foreground">Apply GST</div>
                    <div className="text-[10px] text-muted-foreground">
                      {applyGst ? 'CGST + SGST on' : 'GST off'}
                    </div>
                  </div>
                  <Switch checked={applyGst} onCheckedChange={setApplyGst} />
                </div>
              </div>

              {/* Row 2: Custom GST % override (only when GST is on) */}
              {applyGst && (
                <div className="flex items-center gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-xs">
                  <Switch
                    checked={useCustomGstPercent}
                    onCheckedChange={setUseCustomGstPercent}
                    className="scale-90"
                  />
                  <span className="font-medium">Custom GST %</span>
                  {useCustomGstPercent ? (
                    <>
                      <Input
                        type="number"
                        min={0}
                        max={100}
                        step="0.5"
                        value={customGstPercent}
                        onChange={(e) => setCustomGstPercent(Number(e.target.value))}
                        className="h-7 w-16 text-right text-xs"
                      />
                      <span className="text-[10px] text-muted-foreground">
                        CGST {formatNumber(customGstPercent / 2, 2)}% + SGST {formatNumber(customGstPercent / 2, 2)}%
                      </span>
                    </>
                  ) : (
                    <span className="text-[10px] text-muted-foreground">Per-product rates</span>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          {/* ---- Bill Summary (compact) ---- */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">Bill Summary</CardTitle>
            </CardHeader>
            <CardContent className="space-y-1.5 p-3.5 text-xs">
              <Row label="Subtotal (Taxable)" value={formatINR(totals.subtotal)} />
              <Row label="CGST" value={applyGst ? formatINR(totals.cgst) : '₹0.00 (off)'} />
              <Row label="SGST" value={applyGst ? formatINR(totals.sgst) : '₹0.00 (off)'} />
              <div className="border-t border-border pt-1.5" />
              <Row label="Grand Total" value={formatINR(totals.total)} bold />
              <div className="truncate rounded bg-muted/50 px-2 py-1 text-[11px] text-muted-foreground">
                <span className="font-semibold text-foreground">In Words:</span>{' '}
                {amountToWords(totals.total)}
              </div>

              {/* 2×2 compact stat grid */}
              <div className="grid grid-cols-2 gap-x-3 gap-y-1 rounded-md bg-muted/40 p-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Total Profit</span>
                  <span className={totals.profit >= 0 ? 'font-semibold text-emerald-600' : 'font-semibold text-red-600'}>
                    {formatINR(totals.profit)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Margin</span>
                  <span className="font-medium">{formatNumber(totals.margin, 1)}%</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Avg Profit/Pc</span>
                  <span className={totals.qty > 0 ? 'text-emerald-700' : 'text-muted-foreground'}>
                    {formatINR(totals.qty > 0 ? totals.profit / totals.qty : 0)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-muted-foreground">Items / Pcs</span>
                  <span className="font-medium">{cart.length} / {formatNumber(totals.qty, 0)}</span>
                </div>
              </div>
            </CardContent>
          </Card>

          {/* ---- Horizontal action row: Save & Print + Reset ---- */}
          <div className="flex gap-2">
            <Button onClick={saveAndPrint} className="flex-1 h-9">
              <Save className="mr-1.5 h-4 w-4" /> Save &amp; Print
            </Button>
            <Button variant="outline" onClick={resetForm} className="h-9 px-3">
              <RotateCcw className="mr-1 h-3.5 w-3.5" /> Reset
            </Button>
          </div>

          {lastSavedSale && (
            <Button variant="secondary" className="h-8 w-full text-xs" onClick={() => setPrintOpen(true)}>
              <Printer className="mr-1 h-3.5 w-3.5" /> Reprint {lastSavedSale.sale.invoice_no}
            </Button>
          )}
        </div>
      </div>

      {printOpen && lastSavedSale && (
        <PrintableInvoice
          sale={lastSavedSale.sale}
          items={lastSavedSale.items}
          store={settings}
          customer={customer}
          onClose={() => setPrintOpen(false)}
        />
      )}
    </div>
  )
}

// ----------------------------------------------------------------------------
// Printable Invoice — Compact A5 Memo / Tax Invoice Slip
// ----------------------------------------------------------------------------
// Hardcoded for MATRI ENTERPRISE distributor bills.
// Prints cleanly on A5 portrait (148 × 210 mm), 80mm thermal roll, or
// two-up side-by-side on a single A4 sheet.
//
// Layout (compact, fits ~12-15 line items per slip):
//   1. Header  → Bold "TAX INVOICE" + large centered store name (hardcoded)
//                + subtitle (hardcoded) + address + GSTIN + Mobile
//   2. Bill Info → Party Name & Address, Party GST, Invoice No, Date
//   3. Items Table → DESCRIPTION OF GOODS | HSN | Qnty | Rate | AMOUNT
//   4. Bottom Calc → Total Amount, Add CGST %, Add SGST %, Grand Total,
//                    "Rupees in words".
//   5. Footer  → Bank Details (bottom-left, hardcoded with A/c Name)
//                + "For, MATRI ENTERPRISE - Authorised Signatory" (bottom-right)
//
// All store branding is HARDCODED — does not depend on Settings (so the
// printed bill is always consistent regardless of DB state).
// ----------------------------------------------------------------------------

interface PrintableProps {
  sale: Sale
  items: SaleDraftItem[]
  store: ReturnType<typeof useSettings>
  customer: Customer | undefined
  onClose: () => void
}

// ---- Paper size options for the print preview ----
// Half-A4 landscape (210×148mm) is the default — cutting an A4 sheet
// horizontally in half produces this size, standard in Indian FMCG.
type PaperSize = 'half-a4' | 'a5-portrait' | 'a4'

// On-screen preview max-width per paper size (matches the printable area
// after margins). In print mode, globals.css caps at 200mm.
const PAPER_PREVIEW_WIDTH: Record<PaperSize, string> = {
  'half-a4': '200mm',
  'a5-portrait': '148mm',
  'a4': '190mm',
}

// @page CSS rule injected dynamically so the browser's print dialog uses
// the correct paper size. A dynamic <style> element is the only reliable
// cross-browser way to switch @page at runtime (CSS attribute selectors
// cannot nest @page).
const PAPER_PAGE_CSS: Record<PaperSize, string> = {
  'half-a4': '@media print { @page { margin: 5mm; size: A5 landscape; } }',
  'a5-portrait': '@media print { @page { margin: 5mm; size: A5 portrait; } }',
  'a4': '@media print { @page { margin: 8mm; size: A4 portrait; } }',
}

function getSavedPaperSize(): PaperSize {
  try {
    const saved = localStorage.getItem('matri.invoice.paperSize')
    if (saved === 'half-a4' || saved === 'a5-portrait' || saved === 'a4') {
      return saved
    }
  } catch {
    // localStorage may be disabled — fall through to default
  }
  return 'half-a4'
}

// Hardcoded store branding — the printed memo always shows these exact values.
const STORE_NAME = 'MATRI ENTERPRISE'
const STORE_SUBTITLE = 'Distributor Of : Too Yumn / Trsna Water / Manpasand'
const STORE_ADDRESS = '51, ELACHI CHAKRABORTYPARA ROAD, KOLKATA-700 151'
const STORE_GSTIN = '19DSFPM8845F1Z8'
const STORE_MOBILE = '8777746395 / 9874532121'
const BANK_NAME = 'Bandhan Bank, Rajpur Branch'
const BANK_AC_NAME = 'MATRI ENTERPRISE'
const BANK_AC_NO = '20100077079708'
const BANK_IFSC = 'BDBL0001028'

export function PrintableInvoice({ sale, items, store: _store, customer, onClose }: PrintableProps) {
  // store is intentionally unused — all branding is hardcoded above.
  void _store

  // ---- Paper size state (persisted in localStorage) ----
  const [paperSize, setPaperSize] = useState<PaperSize>(getSavedPaperSize)

  // Inject a dynamic <style id="print-page-style"> element with the correct
  // @page rule for the selected paper size. Updated whenever paperSize changes
  // and removed on unmount so the attribute never leaks between modals.
  useEffect(() => {
    const styleId = 'print-page-style'
    let el = document.getElementById(styleId) as HTMLStyleElement | null
    if (!el) {
      el = document.createElement('style')
      el.id = styleId
      document.head.appendChild(el)
    }
    el.textContent = PAPER_PAGE_CSS[paperSize]
    // Persist the user's choice
    try {
      localStorage.setItem('matri.invoice.paperSize', paperSize)
    } catch {
      // localStorage may be disabled — silently ignore
    }
    return () => {
      // Remove the dynamic style on unmount so it doesn't leak into other
      // print contexts (e.g. DSR print).
      const removed = document.getElementById(styleId)
      if (removed) removed.remove()
    }
  }, [paperSize])

  const partyName = customer?.name ?? sale.customer_name
  const partyAddress = customer?.route_area || ''
  const partyGstin = customer?.gstin || ''

  const anyGstApplied = items.some((it) => it.gst_percent > 0)
  const gstPercentForDisplay = items[0]?.gst_percent ?? 0
  const gstHalfPct = gstPercentForDisplay / 2

  // ---- Print handler: temporarily set document.title so "Save as PDF"
  // auto-names the file after this invoice, then restore after print. ----
  const handlePrint = () => {
    const originalTitle = document.title
    document.title = `${sale.invoice_no}_${partyName}`
    // Restore after print dialog closes (afterprint fires in most browsers).
    const restore = () => {
      document.title = originalTitle
      window.removeEventListener('afterprint', restore)
    }
    window.addEventListener('afterprint', restore)
    // Fallback: restore after 5s in case afterprint doesn't fire.
    setTimeout(() => {
      document.title = originalTitle
      window.removeEventListener('afterprint', restore)
    }, 5000)
    window.print()
  }

  return (
    <div className="print-modal-root no-print-bg fixed inset-0 z-[100] flex items-start justify-center overflow-y-auto bg-black/50 p-4">
      <div className="my-4 w-full max-w-3xl">
        {/* Action bar — paper-size selector + Print / Close */}
        <div className="no-print mb-2 flex flex-wrap items-center justify-end gap-2">
          <span className="text-xs text-muted-foreground">Paper:</span>
          <Select value={paperSize} onValueChange={(v) => setPaperSize(v as PaperSize)}>
            <SelectTrigger className="h-8 w-[210px] text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="half-a4">Half-A4 Landscape (210×148mm)</SelectItem>
              <SelectItem value="a5-portrait">A5 Portrait (148×210mm)</SelectItem>
              <SelectItem value="a4">Full A4 (210×297mm)</SelectItem>
            </SelectContent>
          </Select>
          <Button variant="outline" onClick={handlePrint}>
            <Printer className="mr-1 h-4 w-4" /> Print
          </Button>
          <Button variant="ghost" onClick={onClose}>
            <X className="mr-1 h-4 w-4" /> Close
          </Button>
        </div>

        {/* ============ PRINTABLE AREA — COMPACT TAX MEMO ============ */}
        <div
          id="printable-invoice"
          className="print-area memo-slip rounded-lg bg-white text-black"
          data-paper-size={paperSize}
          style={{ maxWidth: PAPER_PREVIEW_WIDTH[paperSize], padding: '3mm 5mm' }}
        >
          {/* ---------- 1. HEADER (compact, centered) ---------- */}
          <div className="text-center leading-tight">
            {/* Top row: TAX INVOICE (left) + Date (right) — memo-row keeps it side-by-side in print */}
            <div className="memo-row flex items-start justify-between text-[10px] font-bold uppercase">
              <span>TAX INVOICE</span>
              <span>Date : {formatDate(sale.date)}</span>
            </div>
            {/* Main title — tightened from text-2xl to text-xl for Half-A4 fit */}
            <div className="mt-0.5 text-xl font-extrabold uppercase tracking-wide leading-none">
              {STORE_NAME}
            </div>
            {/* CRITICAL: Subtitle inside a thick black box */}
            <div className="mt-1">
              <span className="border-2 border-black px-3 py-0.5 text-[9px] font-bold">
                {STORE_SUBTITLE}
              </span>
            </div>
            {/* Address */}
            <div className="mt-1 text-[9px] font-medium leading-tight">
              {STORE_ADDRESS}
            </div>
            {/* GSTIN + Mobile on one line — memo-row keeps it side-by-side in print */}
            <div className="memo-row mt-0.5 flex items-center justify-center text-[9px] leading-tight">
              <span><span className="font-bold">GSTIN:</span>{' '}
                <span className="font-mono">{STORE_GSTIN}</span>
              </span>
              <span className="mx-2">·</span>
              <span><span className="font-bold">Mobile:</span> {STORE_MOBILE}</span>
            </div>
          </div>

          {/* ---------- 2. CUSTOMER & INVOICE DETAILS (bordered grid) ----------
               memo-grid-2 keeps the 2-column layout side-by-side in print. */}
          <div className="memo-grid-2 mt-1.5 grid grid-cols-2 text-[10px] border-2 border-black">
            {/* Left: Party details */}
            <div className="border-r-2 border-black p-1 leading-tight">
              <div><span className="font-bold">Party Name :</span> {partyName}</div>
              <div><span className="font-bold">Address :</span> {partyAddress || '—'}</div>
              <div><span className="font-bold">Party GST No. :</span> <span className="font-mono">{partyGstin || '—'}</span></div>
            </div>
            {/* Right: Invoice meta */}
            <div className="p-1 text-right leading-tight">
              <div><span className="font-bold">Invoice No. :</span> <span className="font-mono font-bold">{sale.invoice_no}</span></div>
              <div><span className="font-bold">Invoice Date :</span> {formatDate(sale.date)}</div>
            </div>
          </div>

          {/* ---------- 3. ITEM TABLE (solid black borders) ---------- */}
          <table className="memo-table mt-1.5 w-full border-collapse text-[9.5px]">
            <thead>
              <tr className="border-2 border-black bg-gray-100 font-bold uppercase">
                <th className="border border-black px-1 py-0.5 text-left" style={{ width: '40%' }}>
                  DESCRIPTION OF GOODS
                </th>
                <th className="border border-black px-1 py-0.5 text-center" style={{ width: '12%' }}>HSN Code</th>
                <th className="border border-black px-1 py-0.5 text-right" style={{ width: '12%' }}>Qnty.</th>
                <th className="border border-black px-1 py-0.5 text-right" style={{ width: '15%' }}>Rate</th>
                <th className="border border-black px-1 py-0.5 text-right" style={{ width: '21%' }}>AMOUNT</th>
              </tr>
            </thead>
            <tbody>
              {items.map((it, i) => (
                <tr key={i} className="border border-black">
                  <td className="border border-black px-1 py-0.5 leading-tight">
                    <div className="font-medium">{it.product_name}</div>
                  </td>
                  <td className="border border-black px-1 py-0.5 text-center font-mono leading-tight">
                    {it.hsn_code}
                  </td>
                  <td className="border border-black px-1 py-0.5 text-right leading-tight">
                    {formatNumber(it.quantity_pcs, 0)}
                  </td>
                  <td className="border border-black px-1 py-0.5 text-right leading-tight">
                    {formatINR(it.rate)}
                  </td>
                  <td className="border border-black px-1 py-0.5 text-right font-medium leading-tight">
                    {formatINR(it.taxable_amount)}
                  </td>
                </tr>
              ))}
              {/* Fill empty rows — 5 rows for Half-A4 single-page fit */}
              {items.length < 5 &&
                Array.from({ length: 5 - items.length }).map((_, i) => (
                  <tr key={`empty-${i}`} className="border border-black">
                    <td className="border border-black px-1 py-0.5">&nbsp;</td>
                    <td className="border border-black px-1 py-0.5">&nbsp;</td>
                    <td className="border border-black px-1 py-0.5">&nbsp;</td>
                    <td className="border border-black px-1 py-0.5">&nbsp;</td>
                    <td className="border border-black px-1 py-0.5">&nbsp;</td>
                  </tr>
                ))}
            </tbody>
          </table>

          {/* ---------- 4. CALCULATION + RUPEES IN WORDS ----------
               memo-row keeps the words + totals box side-by-side in print. */}
          <div className="memo-row mt-1 flex items-end justify-between text-[10px]">
            <div className="flex-1 pr-2 leading-tight">
              <span className="font-bold">Rupees in words:</span>{' '}
              <span className="italic">{amountToWords(sale.total_amount)}</span>
            </div>
            {/* Right: Calculation block */}
            <table className="memo-table w-2/5 border-collapse text-[10px]">
              <tbody>
                <tr className="border border-black">
                  <td className="border border-black px-1 py-0.5 font-bold">Total Amount</td>
                  <td className="border border-black px-1 py-0.5 text-right font-medium">
                    {formatINR(sale.subtotal)}
                  </td>
                </tr>
                <tr className="border border-black">
                  <td className="border border-black px-1 py-0.5 font-bold">
                    {anyGstApplied ? `Add : CGST    ${formatNumber(gstHalfPct, 2)}%` : 'Add : CGST    0%'}
                  </td>
                  <td className="border border-black px-1 py-0.5 text-right">
                    {anyGstApplied ? formatINR(sale.cgst) : '—'}
                  </td>
                </tr>
                <tr className="border border-black">
                  <td className="border border-black px-1 py-0.5 font-bold">
                    {anyGstApplied ? `Add : SGST    ${formatNumber(gstHalfPct, 2)}%` : 'Add : SGST    0%'}
                  </td>
                  <td className="border border-black px-1 py-0.5 text-right">
                    {anyGstApplied ? formatINR(sale.sgst) : '—'}
                  </td>
                </tr>
                <tr className="border-2 border-black bg-gray-100">
                  <td className="border border-black px-1 py-1 text-[11px] font-extrabold">
                    Grand Total
                  </td>
                  <td className="border border-black px-1 py-1 text-right text-[11px] font-extrabold">
                    {formatINR(sale.total_amount)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          {/* ---------- 5. FOOTER (Bank + Signature, compact grid) ----------
               memo-grid-2 keeps the 2-column layout side-by-side in print.
               Tightened for Half-A4 single-page fit. */}
          <div className="memo-grid-2 mt-1 grid grid-cols-2 gap-2 border-t-2 border-black pt-1 text-[8px] leading-tight">
            {/* Left: Bank Details */}
            <div>
              <div className="font-bold uppercase">Bank Details:</div>
              <div>Bank Name &amp; Branch : {BANK_NAME}</div>
              <div>A/c Name : {BANK_AC_NAME}, A/c No. : {BANK_AC_NO}</div>
              <div>IFSC Code : {BANK_IFSC}</div>
            </div>
            {/* Right: Signature */}
            <div className="text-right">
              <div className="font-bold">For, {STORE_NAME}</div>
              <div className="mt-3 text-[8px] text-gray-700">
                Authorised Signatory
              </div>
            </div>
          </div>
        </div>
        {/* ============ END PRINTABLE AREA ============ */}
      </div>
    </div>
  )
}

// ----------------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------------

function Field({
  label,
  children,
  className,
}: {
  label: string
  children: React.ReactNode
  className?: string
}) {
  return (
    <div className={className}>
      <Label className="mb-1 block text-xs font-medium text-foreground">{label}</Label>
      {children}
    </div>
  )
}

function Row({
  label,
  value,
  bold,
}: {
  label: string
  value: React.ReactNode
  bold?: boolean
}) {
  return (
    <div className="flex items-center justify-between">
      <span className="text-muted-foreground">{label}</span>
      <span className={bold ? 'text-lg font-bold text-foreground' : 'font-medium text-foreground'}>
        {value}
      </span>
    </div>
  )
}
