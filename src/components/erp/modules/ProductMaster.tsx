'use client'

import { useState, useMemo, useEffect, useRef } from 'react'
import { useProducts } from '@/lib/hooks/use-erp'
import {
  ProductService,
  getPurchaseRatePerPiece,
  getSellingRatePerPiece,
  getPurchaseRatePerOuterUnit,
  getSellingRatePerOuterUnit,
  getProfitPerPiece,
  getMarginPercentPerPiece,
  computePurchaseRatePerPiece,
  computeSellingRatePerOuterUnit,
} from '@/lib/services/repository'
import { formatINR, formatNumber } from '@/lib/utils/format'
import { PageHeader, EmptyState, TableSkeleton, SmartEmptyState } from '@/components/erp/EmptyState'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogTrigger,
} from '@/components/ui/dialog'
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
  Package,
  Plus,
  Search,
  Pencil,
  Trash2,
  AlertTriangle,
  Scale,
  WandSparkles,
  FileSpreadsheet,
} from 'lucide-react'
import type { Product } from '@/lib/db/dexie'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { useConfirm } from '@/components/erp/ConfirmDialog'

const UNITS_OUTER = ['Bag', 'Peti', 'Carton', 'Box', 'Case', 'Tray']
const UNITS_BASE = ['Pcs', 'Gm', 'Kg', 'Ml', 'Ltr']
// Loose products can only be sold by weight — restrict the base unit picker
// to Kg/Gm so the POS cart math (which converts Gm→Kg) stays consistent.
const UNITS_LOOSE = ['Kg', 'Gm']

interface FormState {
  sku: string
  company_name: string
  name: string
  category: string
  hsn_code: string
  outer_unit: string
  base_unit: string
  conversion_factor: number
  pack_size: string
  // Loose Product flag — when true, UI hides Outer Unit + Conversion Factor
  // and asks for "Rate per Kg/Gm" instead of per-Bag/per-Pcs.
  is_loose: boolean
  // v4 — flipped pricing model
  // User inputs (primary):
  purchase_rate_per_outer_unit: number // total buying price per Bag/Peti (or per Kg for loose)
  selling_rate_per_piece: number // primary default selling rate per Pcs (or per Kg for loose)
  // Auto-computed (display only — ProductService persists these on save):
  // purchase_rate_per_piece = purchase_rate_per_outer_unit / conversion_factor
  // selling_rate_per_outer_unit = selling_rate_per_piece * conversion_factor
  gst_percent: number
  opening_stock_pcs: number
}

const EMPTY: FormState = {
  sku: '',
  company_name: '',
  name: '',
  category: '',
  hsn_code: '',
  outer_unit: 'Bag',
  base_unit: 'Pcs',
  conversion_factor: 1,
  pack_size: '',
  is_loose: false,
  purchase_rate_per_outer_unit: 0,
  selling_rate_per_piece: 0,
  gst_percent: 0,
  opening_stock_pcs: 0,
}

export function ProductMaster({ onOpenRateList }: { onOpenRateList?: () => void } = {}) {
  const products = useProducts()
  const { toast } = useToast()
  const confirm = useConfirm()
  const [open, setOpen] = useState(false)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [form, setForm] = useState<FormState>(EMPTY)
  const [search, setSearch] = useState('')
  // ---- Duplicate-SKU warning (Add / Edit modal) ----
  const [skuTaken, setSkuTaken] = useState<boolean>(false)
  // Synchronous double-submit lock (useRef) — see save(). `saving` mirrors it
  // to the button's disabled prop.
  const savingRef = useRef(false)
  const [saving, setSaving] = useState(false)

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return products ?? []
    return (products ?? []).filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.sku.toLowerCase().includes(q) ||
        p.company_name.toLowerCase().includes(q) ||
        p.hsn_code.toLowerCase().includes(q)
    )
  }, [products, search])

  // ---- Live duplicate-SKU check ----
  // Whenever the user types in the SKU field, check against all rows
  // (including soft-deleted) so we can warn BEFORE save. In Add mode there's
  // no `editingId`, so the check is against every existing row.
  useEffect(() => {
    if (!open) {
      setSkuTaken(false)
      return
    }
    let cancelled = false
    ProductService.isSkuTaken(form.sku, editingId ?? undefined)
      .then((taken) => {
        if (!cancelled) setSkuTaken(taken)
      })
      .catch(() => {
        if (!cancelled) setSkuTaken(false)
      })
    return () => {
      cancelled = true
    }
  }, [form.sku, open, editingId])

  const openAdd = async () => {
    // Pre-fill the SKU field with the next safe sequential SKU (max+1).
    const nextSku = await ProductService.nextSku()
    setForm({ ...EMPTY, sku: nextSku })
    setEditingId(null)
    setSkuTaken(false)
    setOpen(true)
  }

  const openEdit = (p: Product) => {
    setForm({
      sku: p.sku,
      company_name: p.company_name,
      name: p.name,
      category: p.category ?? '',
      hsn_code: p.hsn_code,
      outer_unit: p.outer_unit,
      base_unit: p.base_unit,
      conversion_factor: p.conversion_factor,
      pack_size: p.pack_size ?? '',
      is_loose: Boolean(p.is_loose),
      // v4 — load the two primary inputs (per-outer buy + per-piece sell)
      purchase_rate_per_outer_unit: getPurchaseRatePerOuterUnit(p),
      selling_rate_per_piece: getSellingRatePerPiece(p),
      gst_percent: p.gst_percent,
      opening_stock_pcs: p.opening_stock_pcs,
    })
    setEditingId(p.id ?? null)
    setSkuTaken(false)
    setOpen(true)
  }

  const save = async () => {
    // Synchronous double-submit lock — a double-click on Add/Update cannot
    // start a parallel create/update. Released in `finally`.
    if (savingRef.current) return
    if (!form.sku || !form.name || !form.company_name) {
      toast({
        title: 'Missing fields',
        description: 'SKU, Company Name and Product Name are required.',
        variant: 'destructive',
      })
      return
    }
    if (skuTaken) {
      toast({
        title: 'Duplicate SKU',
        description: `“${form.sku}” is already used by another product. Pick a unique SKU before saving.`,
        variant: 'destructive',
      })
      return
    }
    savingRef.current = true
    setSaving(true)
    try {
      // ---- Loose Product normalization (mirror of ProductService.create) ----
      // When is_loose is true, force cf=1 and outer_unit=base_unit so the
      // pricing math stays consistent. ProductService also enforces this,
      // but doing it here means the form state + preview are accurate too.
      const isLoose = Boolean(form.is_loose)
      const baseUnit = isLoose
        ? (form.base_unit || 'Kg')
        : form.base_unit
      const outerUnit = isLoose ? baseUnit : form.outer_unit
      const conversionFactor = isLoose ? 1 : Number(form.conversion_factor) || 1

      const purchaseRatePerOuterUnit = Number(form.purchase_rate_per_outer_unit) || 0
      const sellingRatePerPiece = Number(form.selling_rate_per_piece) || 0
      // v4 — compute the auto-derived per-piece / per-outer rates so the
      // payload satisfies the Product interface (which requires all 4 fields).
      const purchaseRatePerPiece =
        conversionFactor > 0 ? purchaseRatePerOuterUnit / conversionFactor : 0
      const sellingRatePerOuterUnit = sellingRatePerPiece * conversionFactor

      const payload = {
        ...form,
        is_loose: isLoose,
        base_unit: baseUnit,
        outer_unit: outerUnit,
        conversion_factor: conversionFactor,
        purchase_rate_per_outer_unit: purchaseRatePerOuterUnit,
        purchase_rate_per_piece: purchaseRatePerPiece,
        selling_rate_per_piece: sellingRatePerPiece,
        selling_rate_per_outer_unit: sellingRatePerOuterUnit,
        gst_percent: Number(form.gst_percent) || 0,
        opening_stock_pcs: Number(form.opening_stock_pcs) || 0,
      }
      if (editingId) {
        await ProductService.update(editingId, payload)
        toast({ title: 'Product updated', description: payload.name })
      } else {
        await ProductService.create(payload)
        toast({ title: 'Product added', description: payload.name })
      }
      setOpen(false)
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e)
      if (msg.startsWith('DUPLICATE_SKU:')) {
        // Service-level backstop fired (stale live-check or a programmatic
        // caller such as custom-item save-to-master) — clear destructive toast.
        toast({ title: 'Duplicate SKU', description: msg.replace('DUPLICATE_SKU:', '').trim(), variant: 'destructive' })
      } else {
        toast({ title: 'Save failed', description: msg, variant: 'destructive' })
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const remove = async (p: Product) => {
    // Non-blocking confirm dialog (replaces window.confirm).
    const ok = await confirm({
      title: `Delete product "${p.name}"?`,
      description:
        'This soft-deletes the product and moves it to the Recycle Bin. ' +
        'Historical sales / purchases that reference this product keep their ' +
        'snapshots intact. Restore from the Recycle Bin to bring it back.',
      confirmLabel: 'Delete',
      destructive: true,
    })
    if (!ok) return
    try {
      await ProductService.remove(p.id!)
      toast({ title: 'Product deleted', description: p.name })
    } catch (e) {
      toast({
        title: 'Delete failed',
        description: String(e),
        variant: 'destructive',
      })
    }
  }

  // ---- Fix Serial Numbers ----
  // Re-assigns 001, 002, ... to all NON-DELETED products, sorted by id ASC
  // (creation order). Only the changed rows are written back; each changed
  // row is marked isSynced=false so it queues for Turso push. Safe because
  // sales / purchases / damages link via numeric product_id (BigInt FK), not
  // the display SKU string.
  const [fixing, setFixing] = useState(false)
  const fixSerials = async () => {
    setFixing(true)
    try {
      const result = await ProductService.fixSerialNumbers()
      if (result.changed === 0) {
        toast({
          title: 'Serial numbers already clean',
          description: `All ${result.total} SKUs were already sequential — no changes needed.`,
        })
      } else {
        toast({
          title: 'Serial numbers fixed',
          description: `Re-assigned ${result.changed} of ${result.total} SKUs (001 → ${String(
            result.total
          ).padStart(3, '0')}). Queued for sync.`,
        })
      }
    } catch (e) {
      toast({
        title: 'Fix failed',
        description: String(e),
        variant: 'destructive',
      })
    } finally {
      setFixing(false)
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Product Master"
        description="Maintain SKUs, unit hierarchy (Outer → Base), GST, and pricing."
        actions={
          <div className="flex items-center gap-2">
            {/* ---- Rate List (1-click printable + CSV) ----
                Opens the rate-list modal mounted at the app root (page.tsx).
                The modal supports Market / Retailer mode (hides purchase rate
                + stock) and Internal Office mode (includes them). */}
            <Button
              variant="outline"
              onClick={() => onOpenRateList?.()}
              title="Generate a printable / downloadable product rate list"
            >
              <FileSpreadsheet className="mr-1 h-4 w-4" /> Rate List
            </Button>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  variant="outline"
                  disabled={fixing || (products?.length ?? 0) === 0}
                  title="Re-number all SKUs sequentially (001, 002, ...)"
                >
                  <WandSparkles className="mr-1 h-4 w-4" />
                  {fixing ? 'Fixing…' : 'Fix Serial Numbers'}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Fix Product Serial Numbers?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This will re-assign sequential SKUs{' '}
                    <code className="rounded bg-muted px-1 py-0.5 text-[11px]">
                      001
                    </code>
                    ,{' '}
                    <code className="rounded bg-muted px-1 py-0.5 text-[11px]">
                      002
                    </code>
                    , … to all <strong>non-deleted</strong> products, sorted by
                    creation order. Only the rows whose SKU actually changed
                    will be saved (and queued for sync to Turso). Purchases,
                    sales, damages, and returns link to products via numeric
                    IDs, so historical transactions stay 100% intact.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={fixing}>Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    disabled={fixing}
                    onClick={(e) => {
                      e.preventDefault()
                      fixSerials()
                    }}
                  >
                    {fixing ? 'Fixing…' : 'Fix Serial Numbers'}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
            <Dialog open={open} onOpenChange={setOpen}>
              <DialogTrigger asChild>
                <Button onClick={openAdd}>
                  <Plus className="mr-1 h-4 w-4" /> Add Product
                </Button>
              </DialogTrigger>
            </Dialog>
          </div>
        }
      />

      <Card>
        <CardContent className="p-4">
          <div className="relative mb-3 max-w-md">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input

              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="pl-9"
            />
          </div>

          {products === undefined ? (
            <TableSkeleton rows={6} cols={8} />
          ) : filtered.length === 0 ? (
            <SmartEmptyState
              totalUnfilteredCount={(products ?? []).length}
              filteredCount={0}
              isLoading={products === undefined}
              icon={<Package className="h-6 w-6" />}
              entityName="products"
              onReset={() => setSearch('')}
            />
          ) : (
            <div className="scrollbar-thin overflow-x-auto rounded-md border border-border">
              <Table>
                <TableHeader className="sticky top-0 z-10 bg-card">
                  <TableRow>
                    <TableHead>SKU</TableHead>
                    <TableHead>Company</TableHead>
                    <TableHead>Product Name</TableHead>
                    <TableHead>HSN</TableHead>
                    <TableHead>Unit Hierarchy</TableHead>
                    <TableHead className="text-right">Buy Rate</TableHead>
                    <TableHead className="text-right">Sell Rate</TableHead>
                    <TableHead className="text-right">Margin/Pcs</TableHead>
                    <TableHead className="text-right">GST%</TableHead>
                    <TableHead className="text-right">Stock</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map((p) => (
                    <TableRow key={p.id}>
                      <TableCell className="font-mono text-xs">{p.sku}</TableCell>
                      <TableCell className="text-xs">{p.company_name}</TableCell>
                      <TableCell className="font-medium">
                        <div className="text-sm">{p.name}</div>
                        {p.pack_size && (
                          <div className="text-xs text-muted-foreground">
                            {p.pack_size}
                          </div>
                        )}
                        {p.is_loose && (
                          <span className="mt-0.5 inline-flex items-center gap-1 rounded-full bg-blue-50 px-1.5 py-0.5 text-[10px] font-semibold text-blue-700">
                            <Scale className="h-2.5 w-2.5" />
                            Loose
                          </span>
                        )}
                      </TableCell>
                      <TableCell className="font-mono text-xs">{p.hsn_code}</TableCell>
                      <TableCell className="text-xs">
                        {p.is_loose ? (
                          <div>
                            <span className="font-medium">Loose</span>{' '}
                            · {p.base_unit}
                          </div>
                        ) : (
                          <div>
                            <span className="font-medium">1 {p.outer_unit}</span>{' '}
                            = {formatNumber(p.conversion_factor, 0)} {p.base_unit}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-right text-xs">
                        <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
                          Buy / {p.outer_unit}
                        </div>
                        <div className="font-medium">{formatINR(getPurchaseRatePerOuterUnit(p))}</div>
                        <div className="mt-1 text-[10px] text-muted-foreground">
                          = <span className="font-semibold text-emerald-700">{formatINR(getPurchaseRatePerPiece(p))}</span> /{p.base_unit}
                        </div>
                      </TableCell>
                      <TableCell className="text-right text-xs">
                        <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
                          Sell / {p.base_unit}
                        </div>
                        <div className="font-medium">{formatINR(getSellingRatePerPiece(p))}</div>
                        <div className="mt-1 text-[10px] text-muted-foreground">
                          = <span className="font-semibold">{formatINR(getSellingRatePerOuterUnit(p))}</span> /{p.outer_unit}
                        </div>
                      </TableCell>
                      <TableCell className="text-right text-xs">
                        <div className="text-[10px] uppercase tracking-wide text-muted-foreground">Margin/Pcs</div>
                        <div className={getProfitPerPiece(p) >= 0 ? 'font-semibold text-emerald-700' : 'font-semibold text-red-700'}>
                          {formatINR(getProfitPerPiece(p))}
                        </div>
                        <div className="text-[10px] text-muted-foreground">
                          {formatNumber(getMarginPercentPerPiece(p), 1)}%
                        </div>
                      </TableCell>
                      <TableCell className="text-right text-xs">
                        {p.gst_percent}%
                      </TableCell>
                      <TableCell className="text-right text-xs">
                        {formatNumber(p.opening_stock_pcs, 0)}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            onClick={() => openEdit(p)}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 text-destructive hover:text-destructive"
                            onClick={() => remove(p)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {editingId ? 'Edit Product' : 'Add Product'}
            </DialogTitle>
          </DialogHeader>

          {/* ---- Packaged / Loose product type toggle ---- */}
          <div className="flex items-center gap-2 rounded-md border border-border bg-muted/30 p-2">
            <span className="text-xs font-medium text-muted-foreground">Type:</span>
            <Button
              type="button"
              variant={!form.is_loose ? 'default' : 'outline'}
              size="sm"
              className="h-7 text-xs"
              onClick={() =>
                setForm({
                  ...form,
                  is_loose: false,
                  // Restore packaged defaults if user switches back
                  base_unit: form.base_unit === 'Kg' || form.base_unit === 'Gm' ? 'Pcs' : form.base_unit,
                  outer_unit: form.outer_unit === form.base_unit ? 'Bag' : form.outer_unit,
                })
              }
            >
              <Package className="mr-1 h-3.5 w-3.5" /> Packaged (Bag/Peti → Pcs)
            </Button>
            <Button
              type="button"
              variant={form.is_loose ? 'default' : 'outline'}
              size="sm"
              className="h-7 text-xs"
              onClick={() =>
                setForm({
                  ...form,
                  is_loose: true,
                  // Force loose defaults: base = Kg, outer = Kg, cf = 1
                  base_unit: 'Kg',
                  outer_unit: 'Kg',
                  conversion_factor: 1,
                })
              }
            >
              <Scale className="mr-1 h-3.5 w-3.5" /> Loose (Kg / Gm)
            </Button>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="SKU *">
              <Input
                value={form.sku}
                onChange={(e) => setForm({ ...form, sku: e.target.value })}
                className="font-mono text-xs"
                placeholder="001"
              />
              {skuTaken && (
                <div className="mt-1 flex items-center gap-1 text-[11px] text-destructive">
                  <AlertTriangle className="h-3 w-3" />
                  This SKU is already used by another product.
                </div>
              )}
            </Field>
            <Field label="Company Name *">
              <Input
                value={form.company_name}
                onChange={(e) => setForm({ ...form, company_name: e.target.value })}

              />
            </Field>
            <Field label="Product Name *" className="sm:col-span-2">
              <Input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}

              />
            </Field>
            <Field label="Category">
              <Input
                value={form.category}
                onChange={(e) => setForm({ ...form, category: e.target.value })}

              />
            </Field>
            <Field label="HSN Code">
              <Input
                value={form.hsn_code}
                onChange={(e) => setForm({ ...form, hsn_code: e.target.value })}

              />
            </Field>
            {/* ---- Outer Unit — hidden for loose products (forced = base_unit) ---- */}
            {!form.is_loose && (
              <Field label="Outer Unit">
                <Select
                  value={form.outer_unit}
                  onValueChange={(v) => setForm({ ...form, outer_unit: v })}
                >
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {UNITS_OUTER.map((u) => (
                      <SelectItem key={u} value={u}>
                        {u}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            )}
            {/* ---- Base Unit — for loose products, restrict to Kg/Gm ---- */}
            <Field label={form.is_loose ? 'Base Unit (weight)' : 'Base Unit'}>
              <Select
                value={form.base_unit}
                onValueChange={(v) =>
                  setForm({
                    ...form,
                    base_unit: v,
                    // Loose: outer_unit forced = base_unit (cf=1 enforced on save)
                    ...(form.is_loose ? { outer_unit: v } : {}),
                  })
                }
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(form.is_loose ? UNITS_LOOSE : UNITS_BASE).map((u) => (
                    <SelectItem key={u} value={u}>
                      {u}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            {/* ---- Conversion Factor — hidden for loose products (forced = 1) ---- */}
            {!form.is_loose && (
              <Field label={`Conversion Factor (1 ${form.outer_unit} = ? ${form.base_unit})`}>
                <Input
                  type="number"
                  min={1}
                  value={form.conversion_factor}
                  onChange={(e) =>
                    setForm({ ...form, conversion_factor: Number(e.target.value) })
                  }
                />
              </Field>
            )}
            <Field label="Pack Size (grams/ml)">
              <Input
                value={form.pack_size}
                onChange={(e) => setForm({ ...form, pack_size: e.target.value })}

              />
            </Field>
            {/* ---- Purchase Rate — label adapts: per-Bag (packaged) vs per-Kg (loose) ---- */}
            <Field label={`Purchase Rate (per ${form.is_loose ? form.base_unit : form.outer_unit}) *`}>
              <Input
                type="number"
                step="0.01"
                value={form.purchase_rate_per_outer_unit}
                onChange={(e) =>
                  setForm({ ...form, purchase_rate_per_outer_unit: Number(e.target.value) })
                }
                placeholder={form.is_loose ? 'e.g. ₹120 per Kg' : 'e.g. ₹600 per Bag'}
              />
            </Field>
            {/* ---- Selling Rate — label adapts: per-Pcs (packaged) vs per-Kg (loose) ---- */}
            <Field label={`Selling Rate (per ${form.base_unit}) *`}>
              <Input
                type="number"
                step="0.01"
                value={form.selling_rate_per_piece}
                onChange={(e) =>
                  setForm({ ...form, selling_rate_per_piece: Number(e.target.value) })
                }
                placeholder={form.is_loose ? 'e.g. ₹150 per Kg' : 'e.g. ₹3.50 per Pcs'}
              />
            </Field>
            <Field label="GST %">
              <Input
                type="number"
                value={form.gst_percent}
                onChange={(e) =>
                  setForm({ ...form, gst_percent: Number(e.target.value) })
                }
              />
            </Field>
            <Field label="Opening Stock (in base units / Pcs)">
              <Input
                type="number"
                value={form.opening_stock_pcs}
                onChange={(e) =>
                  setForm({ ...form, opening_stock_pcs: Number(e.target.value) })
                }
              />
            </Field>
          </div>

          <div className="mt-2 rounded-md border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-900">
            <div className="flex items-center gap-1.5 font-semibold">
              <AlertTriangle className="h-3.5 w-3.5" />
              Auto-Computed Rate Card (v4 per-piece pricing)
            </div>

            <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
              {/* Purchase side */}
              <div className="rounded bg-white/60 px-2 py-1.5">
                <div className="text-[10px] uppercase tracking-wide opacity-70">
                  Purchase Rate (input)
                </div>
                <div>
                  <strong>{formatINR(form.purchase_rate_per_outer_unit)}</strong> /{form.outer_unit}
                  <span className="mx-1 opacity-60">÷ {form.conversion_factor}</span>
                  <span className="mx-1 opacity-60">→</span>
                  <strong className="text-emerald-700">
                    ₹{computePurchaseRatePerPiece(form.purchase_rate_per_outer_unit, form.conversion_factor).toFixed(4)}
                  </strong>{' '}
                  /{form.base_unit}
                </div>
                <div className="text-[10px] opacity-70">
                  purchase_rate_per_piece = {formatINR(form.purchase_rate_per_outer_unit)} ÷ {form.conversion_factor}{' '}
                  = ₹{computePurchaseRatePerPiece(form.purchase_rate_per_outer_unit, form.conversion_factor).toFixed(4)}
                </div>
              </div>

              {/* Selling side */}
              <div className="rounded bg-white/60 px-2 py-1.5">
                <div className="text-[10px] uppercase tracking-wide opacity-70">
                  Selling Rate (input · primary)
                </div>
                <div>
                  <strong>{formatINR(form.selling_rate_per_piece)}</strong> /{form.base_unit}
                  <span className="mx-1 opacity-60">×</span>
                  <span className="mx-1 opacity-60">{form.conversion_factor}</span>
                  <span className="mx-1 opacity-60">→</span>
                  <strong className="text-emerald-700">
                    {formatINR(computeSellingRatePerOuterUnit(form.selling_rate_per_piece, form.conversion_factor))}
                  </strong>{' '}
                  /{form.outer_unit}
                </div>
                <div className="text-[10px] opacity-70">
                  selling_rate_per_outer_unit = {formatINR(form.selling_rate_per_piece)} × {form.conversion_factor}{' '}
                  = {formatINR(computeSellingRatePerOuterUnit(form.selling_rate_per_piece, form.conversion_factor))}
                </div>
              </div>
            </div>

            <div className="mt-2 border-t border-emerald-200 pt-2">
              <div className="flex items-center justify-between">
                <span className="opacity-80">Profit per Piece (= Sell/Pcs − Buy/Pcs)</span>
                {(() => {
                  const profitPerPiece =
                    form.selling_rate_per_piece -
                    computePurchaseRatePerPiece(form.purchase_rate_per_outer_unit, form.conversion_factor)
                  const margin =
                    form.selling_rate_per_piece > 0
                      ? (profitPerPiece / form.selling_rate_per_piece) * 100
                      : 0
                  return (
                    <strong className={profitPerPiece >= 0 ? 'text-emerald-700' : 'text-red-700'}>
                      {formatINR(profitPerPiece)} ({formatNumber(margin, 1)}%)
                    </strong>
                  )
                })()}
              </div>
              <div className="mt-0.5 text-[10px] opacity-70">
                Baseline for POS billing — every line item&apos;s profit uses these per-piece rates directly.
              </div>
            </div>
          </div>

          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button onClick={save} disabled={skuTaken || saving}>
              {saving ? 'Saving…' : (editingId ? 'Update' : 'Add Product')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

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
