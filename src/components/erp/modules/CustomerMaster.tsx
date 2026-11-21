'use client'

import { useState, useMemo, useEffect } from 'react'
import { useCustomers } from '@/lib/hooks/use-erp'
import { CustomerService } from '@/lib/services/repository'
import { formatINR } from '@/lib/utils/format'
import { PageHeader, EmptyState } from '@/components/erp/EmptyState'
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
import { useToast } from '@/hooks/use-toast'
import {
  Users,
  Plus,
  Search,
  Pencil,
  Trash2,
  WandSparkles,
  AlertTriangle,
} from 'lucide-react'
import type { Customer } from '@/lib/db/dexie'

interface FormState {
  customer_id: string
  name: string
  route_area: string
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
  phone: '',
  gstin: '',
  bill_number: '',
  opening_balance: 0,
  customer_type: 'Shop',
}

export function CustomerMaster() {
  const customers = useCustomers()
  const { toast } = useToast()
  const [open, setOpen] = useState(false)
  const [editingId, setEditingId] = useState<number | null>(null)
  const [form, setForm] = useState<FormState>(EMPTY)
  const [search, setSearch] = useState('')
  // ---- Duplicate-customer_id warning (Edit modal) ----
  const [idTaken, setIdTaken] = useState<boolean>(false)

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return customers ?? []
    return (customers ?? []).filter(
      (c) =>
        c.name.toLowerCase().includes(q) ||
        c.customer_id.toLowerCase().includes(q) ||
        c.route_area.toLowerCase().includes(q) ||
        c.phone.toLowerCase().includes(q)
    )
  }, [customers, search])

  // ---- Live duplicate-customer_id check (only in edit mode) ----
  // Whenever the user types in the Customer Code field, debounce-check against
  // all rows (including soft-deleted) so we can warn BEFORE save.
  useEffect(() => {
    if (!open || editingId == null) {
      setIdTaken(false)
      return
    }
    let cancelled = false
    CustomerService.isCustomerIdTaken(form.customer_id, editingId ?? undefined)
      .then((taken) => {
        if (!cancelled) setIdTaken(taken)
      })
      .catch(() => {
        if (!cancelled) setIdTaken(false)
      })
    return () => {
      cancelled = true
    }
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
    if (!form.name) {
      toast({
        title: 'Missing fields',
        description: 'Party Name is required.',
        variant: 'destructive',
      })
      return
    }
    if (!form.customer_id.trim()) {
      toast({
        title: 'Missing Customer Code',
        description: 'Customer Code is required.',
        variant: 'destructive',
      })
      return
    }
    if (idTaken) {
      toast({
        title: 'Duplicate Customer Code',
        description: `“${form.customer_id}” is already used by another customer. Pick a unique code before saving.`,
        variant: 'destructive',
      })
      return
    }
    try {
      const payload = {
        ...form,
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
      toast({ title: 'Save failed', description: String(e), variant: 'destructive' })
    }
  }

  const remove = async (c: Customer) => {
    if (!confirm(`Delete customer "${c.name}"?`)) return
    await CustomerService.remove(c.id!)
    toast({ title: 'Customer deleted', description: c.name })
  }

  // ---- Fix Serial Numbers ----
  // Re-assigns CUST-0001, CUST-0002, ... to all NON-DELETED customers,
  // sorted by id ASC (creation order). Only the changed rows are written
  // back; each changed row is marked isSynced=false so it queues for Turso
  // push. Safe because sales/collections link via numeric customer_id (BigInt
  // FK), not the display string.
  const [fixing, setFixing] = useState(false)
  const fixSerials = async () => {
    setFixing(true)
    try {
      const result = await CustomerService.fixSerialNumbers()
      if (result.changed === 0) {
        toast({
          title: 'Serial numbers already clean',
          description: `All ${result.total} customer codes were already sequential — no changes needed.`,
        })
      } else {
        toast({
          title: 'Serial numbers fixed',
          description: `Re-assigned ${result.changed} of ${result.total} customer codes (CUST-0001 → CUST-${String(
            result.total
          ).padStart(4, '0')}). Queued for sync.`,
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
        title="Customer Master"
        description="Manage retailers, routes, GSTIN, and opening dues."
        actions={
          <div className="flex items-center gap-2">
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button
                  variant="outline"
                  disabled={fixing || (customers?.length ?? 0) === 0}
                  title="Re-number all customer codes sequentially (CUST-0001, CUST-0002, ...)"
                >
                  <WandSparkles className="mr-1 h-4 w-4" />
                  {fixing ? 'Fixing…' : 'Fix Serial Numbers'}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>Fix Customer Serial Numbers?</AlertDialogTitle>
                  <AlertDialogDescription>
                    This will re-assign sequential codes{' '}
                    <code className="rounded bg-muted px-1 py-0.5 text-[11px]">
                      CUST-0001
                    </code>
                    ,{' '}
                    <code className="rounded bg-muted px-1 py-0.5 text-[11px]">
                      CUST-0002
                    </code>
                    , … to all <strong>non-deleted</strong> customers, sorted
                    by creation order. Only the rows whose code actually
                    changed will be saved (and queued for sync to Turso).
                    Sales, collections, and damages link to customers via
                    numeric IDs, so historical transactions stay 100% intact.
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
                  <Plus className="mr-1 h-4 w-4" /> Add Customer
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

          {filtered.length === 0 ? (
            <EmptyState
              title="No customers yet"
              description="Add your first customer to start billing."
              icon={<Users className="h-6 w-6" />}
            />
          ) : (
            <div className="scrollbar-thin overflow-x-auto rounded-md border border-border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Code</TableHead>
                    <TableHead>Party Name</TableHead>
                    <TableHead>Type</TableHead>
                    <TableHead>Route / Area</TableHead>
                    <TableHead>Phone</TableHead>
                    <TableHead>Bill No.</TableHead>
                    <TableHead>GSTIN</TableHead>
                    <TableHead className="text-right">Opening Dues</TableHead>
                    <TableHead className="text-right">Actions</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {filtered.map((c) => (
                    <TableRow key={c.id}>
                      <TableCell className="font-mono text-xs">
                        {c.customer_id}
                      </TableCell>
                      <TableCell className="font-medium">{c.name}</TableCell>
                      <TableCell>
                        <span className={`inline-flex rounded-full px-2 py-0.5 text-[10px] font-semibold ${c.customer_type === 'Household' ? 'bg-purple-100 text-purple-700' : 'bg-sky-100 text-sky-700'}`}>
                          {c.customer_type ?? 'Shop'}
                        </span>
                      </TableCell>
                      <TableCell className="text-xs">{c.route_area || '—'}</TableCell>
                      <TableCell className="text-xs">{c.phone || '—'}</TableCell>
                      <TableCell className="font-mono text-xs">
                        {c.bill_number || '—'}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {c.gstin || '—'}
                      </TableCell>
                      <TableCell className="text-right text-xs">
                        <span
                          className={
                            c.opening_balance > 0
                              ? 'font-medium text-amber-600'
                              : 'text-muted-foreground'
                          }
                        >
                          {formatINR(c.opening_balance)}
                        </span>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-1">
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7"
                            onClick={() => openEdit(c)}
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="icon"
                            className="h-7 w-7 text-destructive hover:text-destructive"
                            onClick={() => remove(c)}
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
                  This code is already used by another customer.
                </div>
              )}
            </Field>
            <Field label="Party Name *">
              <Input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}

              />
            </Field>
            <Field label="Route / Area">
              <Input
                value={form.route_area}
                onChange={(e) => setForm({ ...form, route_area: e.target.value })}

              />
            </Field>
            <Field label="Phone Number">
              <Input
                value={form.phone}
                onChange={(e) => setForm({ ...form, phone: e.target.value })}

              />
            </Field>
            <Field label="GSTIN">
              <Input
                value={form.gstin}
                onChange={(e) => setForm({ ...form, gstin: e.target.value })}

                className="font-mono text-xs"
              />
            </Field>
            <Field label="Bill Number">
              <Input
                value={form.bill_number}
                onChange={(e) => setForm({ ...form, bill_number: e.target.value })}

              />
            </Field>
            <Field label="Opening Balance Dues (₹)">
              <Input
                type="number"
                value={form.opening_balance}
                onChange={(e) =>
                  setForm({ ...form, opening_balance: Number(e.target.value) })
                }
              />
            </Field>
            <Field label="Customer Type">
              <Select
                value={form.customer_type}
                onValueChange={(v: 'Shop' | 'Household') =>
                  setForm({ ...form, customer_type: v })
                }
              >
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="Shop">Shop</SelectItem>
                  <SelectItem value="Household">Household</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button onClick={save} disabled={idTaken}>
              {editingId ? 'Update' : 'Add Customer'}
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
}: {
  label: string
  children: React.ReactNode
}) {
  return (
    <div>
      <Label className="mb-1 block text-xs font-medium text-foreground">{label}</Label>
      {children}
    </div>
  )
}
