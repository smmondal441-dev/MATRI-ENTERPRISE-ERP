'use client'

import { useState, useMemo, useEffect, useRef } from 'react'
import { useCustomers, useSales, useCollections, useSalesReturns, useDues } from '@/lib/hooks/use-erp'
import { CustomerService, SaleService } from '@/lib/services/repository'
import { formatINR, formatDate } from '@/lib/utils/format'
import { PageHeader, EmptyState, TableSkeleton, SmartEmptyState } from '@/components/erp/EmptyState'
import { Card, CardContent } from '@/components/ui/card'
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
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogTrigger,
} from '@/components/ui/dialog'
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Checkbox } from '@/components/ui/checkbox'
import { useToast } from '@/hooks/use-toast'
import { useConfirm } from '@/components/erp/ConfirmDialog'
import {
  Users,
  Plus,
  Search,
  Pencil,
  Trash2,
  WandSparkles,
  AlertTriangle,
  Route as RouteIcon,
  BookOpen,
  Printer,
} from 'lucide-react'
import type { Customer } from '@/lib/db/dexie'
import { PartyKhataModal } from './PartyKhata'

interface FormState {
  customer_id: string
  name: string
  route_area: string
  route: string
  phone: string
  gstin: string
  bill_number: string
  opening_balance: number
  customer_type: 'Shop' | 'Household'
}

const EMPTY: FormState = {
  customer_id: '',
  name: '',
  route_area: '',
  route: '',
  phone: '',
  gstin: '',
  bill_number: '',
  opening_balance: 0,
  customer_type: 'Shop',
}

export function CustomerMaster() {
  const customers = useCustomers()
  const { toast } = useToast()
  const confirm = useConfirm()
  const [open, setOpen] = useState(false)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [form, setForm] = useState<FormState>(EMPTY)
  const [search, setSearch] = useState('')
  const [routeFilter, setRouteFilter] = useState<string>('all')
  const [idTaken, setIdTaken] = useState<boolean>(false)
  // Synchronous double-submit lock (useRef) — see save(). `saving` mirrors it
  // to the button's disabled prop.
  const savingRef = useRef(false)
  const [saving, setSaving] = useState(false)
  // ---- Bulk selection ----
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set())
  const [bulkRoute, setBulkRoute] = useState('')
  // ---- Khata modal ----
  const [khataCustomerId, setKhataCustomerId] = useState<number | null>(null)

  // ---- Unique routes for datalist + filter dropdown ----
  const routes = useMemo(() => {
    const set = new Set<string>()
    ;(customers ?? []).forEach((c) => {
      const r = (c.route ?? c.route_area ?? '').trim()
      if (r) set.add(r)
    })
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [customers])

  const filtered = useMemo(() => {
    let list = customers ?? []
    // Route filter
    if (routeFilter === 'unassigned') {
      list = list.filter((c) => !((c.route ?? c.route_area ?? '').trim()))
    } else if (routeFilter !== 'all') {
      list = list.filter((c) => (c.route ?? c.route_area ?? '').trim() === routeFilter)
    }
    // Search filter
    const q = search.trim().toLowerCase()
    if (q) {
      list = list.filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          c.customer_id.toLowerCase().includes(q) ||
          (c.route_area ?? '').toLowerCase().includes(q) ||
          (c.route ?? '').toLowerCase().includes(q) ||
          c.phone.toLowerCase().includes(q)
      )
    }
    return list
  }, [customers, search, routeFilter])

  // ---- Live duplicate-customer_id check ----
  useEffect(() => {
    if (!open || editingId == null) {
      setIdTaken(false)
      return
    }
    let cancelled = false
    CustomerService.isCustomerIdTaken(form.customer_id, editingId ?? undefined)
      .then((taken) => { if (!cancelled) setIdTaken(taken) })
      .catch(() => { if (!cancelled) setIdTaken(false) })
    return () => { cancelled = true }
  }, [form.customer_id, open, editingId])

  const openAdd = async () => {
    const nextId = await CustomerService.nextCustomerId()
    setForm({ ...EMPTY, customer_id: nextId })
    setEditingId(null)
    setIdTaken(false)
    setOpen(true)
  }

  const openEdit = (c: Customer) => {
    setForm({
      customer_id: c.customer_id,
      name: c.name,
      route_area: c.route_area,
      route: c.route ?? c.route_area ?? '',
      phone: c.phone,
      gstin: c.gstin ?? '',
      bill_number: c.bill_number ?? '',
      opening_balance: c.opening_balance,
      customer_type: (c.customer_type as 'Shop' | 'Household') ?? 'Shop',
    })
    setEditingId(c.id ?? null)
    setIdTaken(false)
    setOpen(true)
  }

  const save = async () => {
    // Synchronous double-submit lock — a double-click on Add/Update cannot
    // start a parallel create/update. Released in `finally`.
    if (savingRef.current) return
    if (!form.name) {
      toast({ title: 'Missing fields', description: 'Party Name is required.', variant: 'destructive' })
      return
    }
    if (!form.customer_id.trim()) {
      toast({ title: 'Missing Customer Code', description: 'Customer Code is required.', variant: 'destructive' })
      return
    }
    if (idTaken) {
      toast({ title: 'Duplicate Customer Code', description: `"${form.customer_id}" is already used.`, variant: 'destructive' })
      return
    }
    savingRef.current = true
    setSaving(true)
    try {
      const payload = {
        ...form,
        route: form.route.trim() || undefined,
        opening_balance: Number(form.opening_balance) || 0,
      }
      if (editingId) {
        await CustomerService.update(editingId, payload)
        toast({ title: 'Customer updated', description: payload.name })
      } else {
        await CustomerService.create(payload)
        toast({ title: 'Customer added', description: payload.name })
      }
      setOpen(false)
    } catch (e) {
      const msg = String(e instanceof Error ? e.message : e)
      if (msg.startsWith('DUPLICATE_CUSTOMER_CODE:')) {
        // Service-level backstop fired (e.g. a stale live-check or a
        // programmatic caller) — show a clear destructive toast.
        toast({ title: 'Duplicate Customer Code', description: msg.replace('DUPLICATE_CUSTOMER_CODE:', '').trim(), variant: 'destructive' })
      } else {
        toast({ title: 'Save failed', description: msg, variant: 'destructive' })
      }
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const remove = async (c: Customer) => {
    const ok = await confirm({
      title: `Delete customer "${c.name}"?`,
      description:
        'This soft-deletes the customer and moves them to the Recycle Bin. ' +
        'Historical sales and collections that reference this customer keep their ' +
        'snapshots intact. Restore from the Recycle Bin to bring them back.',
      confirmLabel: 'Delete',
      destructive: true,
    })
    if (!ok) return
    try {
      await CustomerService.remove(c.id!)
      toast({ title: 'Customer deleted', description: c.name })
    } catch (e) {
      toast({ title: 'Delete failed', description: String(e), variant: 'destructive' })
    }
  }

  // ---- Fix Serial Numbers ----
  const [fixing, setFixing] = useState(false)
  const fixSerials = async () => {
    setFixing(true)
    try {
      const result = await CustomerService.fixSerialNumbers()
      toast({
        title: result.changed === 0 ? 'Serial numbers already clean' : 'Serial numbers fixed',
        description: result.changed === 0
          ? `All ${result.total} codes were already sequential.`
          : `Re-assigned ${result.changed} of ${result.total} codes. Queued for sync.`,
      })
    } catch (e) {
      toast({ title: 'Fix failed', description: String(e), variant: 'destructive' })
    } finally {
      setFixing(false)
    }
  }

  // ---- Auto-Fill Routes ----
  // FIX: Previously this checked `c.route ?? c.route_area` which meant any
  // customer whose `route_area` was non-empty was considered "already has a
  // route" — even if the dedicated `route` field was genuinely empty. The
  // spec says to check the raw `c.route` field only, so customers with a
  // blank `route` but a non-blank `route_area` ARE candidates for auto-fill.
  // Also added a preview step (ConfirmDialog showing the affected count +
  // sample names) before writing, and try/catch error handling.
  const [autoFilling, setAutoFilling] = useState(false)
  const autoFillRoutes = async () => {
    setAutoFilling(true)
    try {
      const { db } = await import('@/lib/db/dexie')
      const { scheduleSync } = await import('@/lib/services/sync')
      const all = await db.customers.toArray()
      // Check the RAW `route` field (not `route ?? route_area`). Only
      // customers with a blank `route` AND a non-blank `route_area` are
      // candidates for auto-fill.
      const toUpdate = all.filter((c) => {
        const rawRoute = (c.route ?? '').trim()
        const addr = (c.route_area ?? '').trim()
        return !rawRoute && addr.length > 0 && !c.is_deleted
      })

      if (toUpdate.length === 0) {
        toast({
          title: 'No customers to update',
          description: 'All customers with an address already have a route assigned.',
        })
        return
      }

      // ---- Preview: show affected customers in a ConfirmDialog ----
      const sampleNames = toUpdate.slice(0, 5).map((c) => c.name).join(', ')
      const moreCount = toUpdate.length - 5
      const ok = await confirm({
        title: `Auto-fill routes for ${toUpdate.length} customer(s)?`,
        description:
          `This will copy each customer's address into their dedicated "route" ` +
          `field (title-cased, trimmed). Affected: ${sampleNames}` +
          (moreCount > 0 ? ` … and ${moreCount} more.` : '') +
          ' Changes are queued for sync to Turso.',
        confirmLabel: 'Auto-fill',
      })
      if (!ok) return

      // ---- Apply the update ----
      let count = 0
      for (const c of toUpdate) {
        const normalized = addrToTitleCase((c.route_area ?? '').trim())
        await db.customers.update(c.id!, {
          route: normalized,
          isSynced: false,
          synced_at: null,
        })
        count++
      }
      if (count > 0) scheduleSync('customers')
      toast({
        title: 'Routes auto-filled',
        description: `${count} customer(s) updated with route from address. Queued for sync.`,
      })
    } catch (e) {
      toast({ title: 'Auto-fill failed', description: String(e), variant: 'destructive' })
    } finally {
      setAutoFilling(false)
    }
  }

  // ---- Bulk Assign Route ----
  const bulkAssignRoute = async () => {
    if (selectedIds.size === 0 || !bulkRoute.trim()) return
    try {
      const { db } = await import('@/lib/db/dexie')
      const { scheduleSync } = await import('@/lib/services/sync')
      const route = bulkRoute.trim()
      for (const id of selectedIds) {
        await db.customers.update(id, {
          route,
          isSynced: false,
          synced_at: null,
        })
      }
      scheduleSync('customers')
      toast({
        title: 'Route assigned',
        description: `${selectedIds.size} customer(s) assigned to "${route}". Queued for sync.`,
      })
      setSelectedIds(new Set())
      setBulkRoute('')
    } catch (e) {
      toast({ title: 'Bulk assign failed', description: String(e), variant: 'destructive' })
    }
  }

  const toggleSelect = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const toggleSelectAll = () => {
    if (selectedIds.size === filtered.length) {
      setSelectedIds(new Set())
    } else {
      setSelectedIds(new Set(filtered.map((c) => c.id!).filter(Boolean)))
    }
  }

  return (
    <div className="space-y-4">
      <PageHeader
        title="Customer Master"
        description="Manage retailers, routes, GSTIN, and opening dues."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              disabled={autoFilling}
              onClick={autoFillRoutes}
              title="Auto-fill route from address for customers with no route"
            >
              <RouteIcon className="mr-1 h-4 w-4" />
              {autoFilling ? 'Filling…' : 'Auto-Fill Routes'}
            </Button>
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  variant="outline"
                  disabled={fixing || (customers?.length ?? 0) === 0}
                  title="Re-number all customer codes sequentially"
                >
                  <WandSparkles className="mr-1 h-4 w-4" />
                  {fixing ? 'Fixing…' : 'Fix Serial Numbers'}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Fix Customer Serial Numbers?</AlertDialogTitle>
                  <AlertDialogDescription>
                    Re-assigns sequential codes CUST-0001, CUST-0002, … to all non-deleted customers.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel disabled={fixing}>Cancel</AlertDialogCancel>
                  <AlertDialogAction
                    disabled={fixing}
                    onClick={(e) => { e.preventDefault(); fixSerials() }}
                  >
                    {fixing ? 'Fixing…' : 'Fix Serial Numbers'}
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
            <Dialog open={open} onOpenChange={setOpen}>
              <DialogTrigger asChild>
                <Button onClick={openAdd}>
                  <Plus className="mr-1 h-4 w-4" /> Add Customer
                </Button>
              </DialogTrigger>
            </Dialog>
          </div>
        }
      />

      {/* ---- Bulk selection action bar ---- */}
      {selectedIds.size > 0 && (
        <div className="sticky top-0 z-20 flex flex-wrap items-center gap-2 rounded-md border border-blue-200 bg-blue-50 p-3 shadow-sm">
          <span className="text-sm font-medium text-blue-900">
            {selectedIds.size} selected
          </span>
          <datalist id="routes-datalist">
            {routes.map((r) => <option key={r} value={r} />)}
          </datalist>
          <Input
            list="routes-datalist"
            value={bulkRoute}
            onChange={(e) => setBulkRoute(e.target.value)}
            placeholder="Route / Area…"
            className="h-8 max-w-xs text-xs"
          />
          <Button size="sm" className="h-8" onClick={bulkAssignRoute} disabled={!bulkRoute.trim()}>
            Assign Route to Selected ({selectedIds.size})
          </Button>
          <Button variant="ghost" size="sm" className="h-8" onClick={() => setSelectedIds(new Set())}>
            Clear
          </Button>
        </div>
      )}

      <Card>
        <CardContent className="p-4">
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <div className="relative min-w-0 flex-1 max-w-md">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-9"
                placeholder="Search name / code / phone…"
              />
            </div>
            <Select value={routeFilter} onValueChange={setRouteFilter}>
              <SelectTrigger className="h-9 w-44 text-xs">
                <SelectValue placeholder="All Routes" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Routes</SelectItem>
                {routes.map((r) => (
                  <SelectItem key={r} value={r}>{r}</SelectItem>
                ))}
                <SelectItem value="unassigned">Unassigned (No Route)</SelectItem>
              </SelectContent>
            </Select>
          </div>

          {customers === undefined ? (
            <TableSkeleton rows={6} cols={7} />
          ) : filtered.length === 0 ? (
            <SmartEmptyState
              totalUnfilteredCount={(customers ?? []).length}
              filteredCount={0}
              isLoading={customers === undefined}
              icon={<Users className="h-6 w-6" />}
              entityName="customers"
              onReset={() => { setSearch(''); setRouteFilter('all') }}
            />
          ) : (
            <div className="scrollbar-thin overflow-x-auto rounded-md border border-border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="w-10">
                      <Checkbox
                        checked={selectedIds.size === filtered.length && filtered.length > 0}
                        onCheckedChange={toggleSelectAll}
                      />
                    </TableHead>
                    <TableHead>Code</TableHead>
                    <TableHead>Party Name</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Route</TableHead>
                    <TableHead>Phone</TableHead>
                    <TableHead className="text-right">Opening Dues</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map((c) => {
                    const route = (c.route ?? c.route_area ?? '').trim()
                    return (
                      <TableRow key={c.id}>
                        <TableCell>
                          <Checkbox
                            checked={selectedIds.has(c.id!)}
                            onCheckedChange={() => toggleSelect(c.id!)}
                          />
                        </TableCell>
                        <TableCell className="font-mono text-xs">{c.customer_id}</TableCell>
                        <TableCell className="font-medium">{c.name}</TableCell>
                        <TableCell>
                          <span className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${c.customer_type === 'Household' ? 'bg-purple-100 text-purple-700' : 'bg-sky-100 text-sky-700'}`}>
                            {c.customer_type ?? 'Shop'}
                          </span>
                        </TableCell>
                        <TableCell>
                          {route ? (
                            <span className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-0.5 text-[10px] font-semibold text-blue-700">
                              <RouteIcon className="h-2.5 w-2.5" />
                              {route}
                            </span>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell className="text-xs">{c.phone || '—'}</TableCell>
                        <TableCell className="text-right text-xs">
                          <span className={c.opening_balance > 0 ? 'font-medium text-amber-600' : 'text-muted-foreground'}>
                            {formatINR(c.opening_balance)}
                          </span>
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="flex justify-end gap-1">
                            <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => setKhataCustomerId(c.id!)} title="Party Khata">
                              <BookOpen className="h-3.5 w-3.5" />
                            </Button>
                            <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => openEdit(c)} title="Edit">
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                            <Button variant="ghost" size="icon" className="h-7 w-7 text-destructive" onClick={() => remove(c)} title="Delete">
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          </div>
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

      {/* ---- Add/Edit Dialog ---- */}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{editingId ? 'Edit Customer' : 'Add Customer'}</DialogTitle>
          </DialogHeader>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="Customer Code">
              <Input
                value={form.customer_id}
                onChange={(e) => setForm({ ...form, customer_id: e.target.value })}
                className="font-mono text-xs"
                placeholder="CUST-0001"
              />
              {idTaken && (
                <div className="mt-1 flex items-center gap-1 text-[11px] text-destructive">
                  <AlertTriangle className="h-3 w-3" />
                  This code is already used.
                </div>
              )}
            </Field>
            <Field label="Party Name *">
              <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Field>
            <Field label="Route / Area">
              <Input
                list="routes-datalist"
                value={form.route}
                onChange={(e) => setForm({ ...form, route: e.target.value })}
                placeholder="e.g. MG Road, Sector 14"
              />
            </Field>
            <Field label="Address (route_area)">
              <Input
                value={form.route_area}
                onChange={(e) => setForm({ ...form, route_area: e.target.value })}
              />
            </Field>
            <Field label="Phone Number">
              <Input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} />
            </Field>
            <Field label="GSTIN">
              <Input value={form.gstin} onChange={(e) => setForm({ ...form, gstin: e.target.value })} className="font-mono text-xs" />
            </Field>
            <Field label="Bill Number">
              <Input value={form.bill_number} onChange={(e) => setForm({ ...form, bill_number: e.target.value })} />
            </Field>
            <Field label="Opening Balance Dues (₹)">
              <Input
                type="number"
                value={form.opening_balance}
                onChange={(e) => setForm({ ...form, opening_balance: Number(e.target.value) })}
              />
            </Field>
            <Field label="Customer Type">
              <Select value={form.customer_type} onValueChange={(v: 'Shop' | 'Household') => setForm({ ...form, customer_type: v })}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="Shop">Shop</SelectItem>
                  <SelectItem value="Household">Household</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>Cancel</Button>
            <Button onClick={save} disabled={idTaken || saving}>
              {saving ? 'Saving…' : (editingId ? 'Update' : 'Add Customer')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ---- Party Khata Modal ---- */}
      {khataCustomerId && (
        <PartyKhataModal
          customerId={khataCustomerId}
          onClose={() => setKhataCustomerId(null)}
        />
      )}
    </div>
  )
}

// ---- Helper: title-case an address string ----
function addrToTitleCase(s: string): string {
  return s
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\w\S*/g, (t) => t.charAt(0).toUpperCase() + t.slice(1).toLowerCase())
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <Label className="mb-1 block text-xs font-medium text-foreground">{label}</Label>
      {children}
    </div>
  )
}
