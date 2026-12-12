'use client'

// Modal state-reset-on-open pattern + query-change polling triggers
// react-hooks/set-state-in-effect; the resets are intentional (each palette
// open should start with fresh "show more" toggles, and query changes should
// reset the slice so the user sees capped results first).
/* eslint-disable react-hooks/set-state-in-effect */

// ============================================================================
// CommandPalette — Ctrl+K / Cmd+K global search & quick-action launcher
// ----------------------------------------------------------------------------
// Triggered by the global Ctrl+K / Cmd+K hotkey (registered in page.tsx). Lets
// the operator search across:
//   • Modules (Dashboard, Product Master, Sales Bill, etc.)
//   • Customers (by name / customer_id / route_area / phone)
//   • Products (by name / SKU / company_name)
//   • Quick actions ("Print Godown Pick List", "Print Product Rate List",
//     "+ Sales Bill", "+ Purchase", "+ Collection")
//
// Uses the existing shadcn/ui Command primitives (built on top of cmdk).
// Keyboard-first: ArrowUp/Down to navigate, Enter to run, Esc to close.
// ============================================================================

import { useEffect, useState } from 'react'
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
} from '@/components/ui/command'
import {
  LayoutDashboard,
  Package,
  Users,
  Truck,
  Receipt,
  BookOpen,
  Wallet,
  Warehouse,
  AlertTriangle,
  Undo2,
  FileText,
  CalendarRange,
  Settings,
  Recycle,
  PackageSearch,
  ClipboardList,
  FileSpreadsheet,
  Plus,
} from 'lucide-react'
import type { LucideIcon } from 'lucide-react'
import type { ModuleKey } from '@/app/page'
import type { Customer, Product } from '@/lib/db/dexie'

interface CommandPaletteProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  // Module navigation
  onNavigate: (key: ModuleKey) => void
  // Quick-action callbacks
  onQuickAction: (action: 'godown-pick-list' | 'rate-list' | 'sales-bill' | 'purchase' | 'collection') => void
  // Live data for search
  customers: Customer[] | undefined
  products: Product[] | undefined
}

interface ModuleCommand {
  key: ModuleKey
  label: string
  icon: LucideIcon
  group: string
}

const MODULE_COMMANDS: ModuleCommand[] = [
  { key: 'dashboard', label: 'Dashboard', icon: LayoutDashboard, group: 'Modules' },
  { key: 'products', label: 'Product Master', icon: Package, group: 'Modules' },
  { key: 'customers', label: 'Customer Master', icon: Users, group: 'Modules' },
  { key: 'purchases', label: 'Purchase Entry', icon: Truck, group: 'Modules' },
  { key: 'billing', label: 'Sales Bill (POS)', icon: Receipt, group: 'Modules' },
  { key: 'sales-ledger', label: 'Sales Ledger', icon: BookOpen, group: 'Modules' },
  { key: 'collections', label: 'Collection & Dues', icon: Wallet, group: 'Modules' },
  { key: 'inventory', label: 'Inventory Ledger', icon: Warehouse, group: 'Modules' },
  { key: 'damages', label: 'Damage & Adjustment', icon: AlertTriangle, group: 'Modules' },
  { key: 'returns', label: 'Stock Returns', icon: Undo2, group: 'Modules' },
  { key: 'gst-reports', label: 'GST & Tax Reports', icon: FileText, group: 'Modules' },
  { key: 'monthly-bills', label: 'Monthly Bill Summary', icon: CalendarRange, group: 'Modules' },
  { key: 'product-sales', label: 'Product-Wise Sales', icon: PackageSearch, group: 'Modules' },
  { key: 'recycle-bin', label: 'Recycle Bin', icon: Recycle, group: 'Modules' },
  { key: 'settings', label: 'Settings & Backup', icon: Settings, group: 'Modules' },
]

interface QuickAction {
  id: 'godown-pick-list' | 'rate-list' | 'sales-bill' | 'purchase' | 'collection'
  label: string
  hint: string
  icon: LucideIcon
}

const QUICK_ACTIONS: QuickAction[] = [
  { id: 'sales-bill', label: 'New Sales Bill', hint: 'Open the POS billing screen', icon: Receipt },
  { id: 'purchase', label: 'New Purchase Entry', hint: 'Record an incoming purchase', icon: Truck },
  { id: 'collection', label: 'New Collection', hint: 'Record a customer payment', icon: Wallet },
  { id: 'godown-pick-list', label: 'Print Godown Pick List', hint: 'Consolidated item-wise load sheet', icon: ClipboardList },
  { id: 'rate-list', label: 'Print Product Rate List', hint: 'Market / Internal rate list PDF', icon: FileSpreadsheet },
]

// Initial render cap for each search-result group. The user can click
// "Show more" to expand to the full list. This keeps the palette snappy
// when there are thousands of customers / products.
const INITIAL_SLICE = 6

export function CommandPalette({
  open,
  onOpenChange,
  onNavigate,
  onQuickAction,
  customers,
  products,
}: CommandPaletteProps) {
  // "Show more" toggles for each group. Reset when the palette closes.
  const [showAllCust, setShowAllCust] = useState(false)
  const [showAllProd, setShowAllProd] = useState(false)
  // Track the current search query so we can reset "show more" when the
  // query changes (a new search should start with the capped slice).
  const [lastQuery, setLastQuery] = useState('')

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onOpenChange(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onOpenChange])

  // Reset "show more" toggles whenever the palette opens or the query changes.
  // We detect query changes via the CommandInput's value (read from the DOM
  // because cmdk doesn't expose a controlled value prop in our wrapper).
  useEffect(() => {
    if (!open) {
      setShowAllCust(false)
      setShowAllProd(false)
      setLastQuery('')
      return
    }
    // Poll the input value to detect query changes (cmdk manages the input
    // internally; this is the simplest way to react to query changes without
    // forking the Command primitive).
    const interval = setInterval(() => {
      const input = document.querySelector('[cmdk-input]') as HTMLInputElement | null
      const q = input?.value ?? ''
      if (q !== lastQuery) {
        setLastQuery(q)
        setShowAllCust(false)
        setShowAllProd(false)
      }
    }, 150)
    return () => clearInterval(interval)
  }, [open, lastQuery])

  const handleModule = (key: ModuleKey) => {
    onNavigate(key)
    onOpenChange(false)
  }
  const handleQuickAction = (id: QuickAction['id']) => {
    onQuickAction(id)
    onOpenChange(false)
  }
  const handleCustomer = (c: Customer) => {
    onNavigate('customers')
    onOpenChange(false)
    void c
  }
  const handleProduct = (p: Product) => {
    onNavigate('products')
    onOpenChange(false)
    void p
  }

  // ---- Filter the FULL customer + product arrays first, then slice ----
  // The previous implementation sliced the array to 6 BEFORE filtering,
  // which meant typing a search query only matched within the first 6
  // customers/products — making the search feel broken for large datasets.
  // Now we filter the full array first, then slice the rendered matches.
  const custQuery = lastQuery.trim().toLowerCase()
  const custMatches = (customers ?? []).filter((c) => {
    if (!custQuery) return true
    return (
      c.name.toLowerCase().includes(custQuery) ||
      (c.customer_id ?? '').toLowerCase().includes(custQuery) ||
      (c.route_area ?? '').toLowerCase().includes(custQuery) ||
      (c.phone ?? '').toLowerCase().includes(custQuery)
    )
  })
  const prodMatches = (products ?? []).filter((p) => {
    if (!custQuery) return true
    return (
      p.name.toLowerCase().includes(custQuery) ||
      (p.sku ?? '').toLowerCase().includes(custQuery) ||
      (p.company_name ?? '').toLowerCase().includes(custQuery)
    )
  })

  // Slice for rendering. When "show more" is on, render the full list.
  const custList = showAllCust ? custMatches : custMatches.slice(0, INITIAL_SLICE)
  const prodList = showAllProd ? prodMatches : prodMatches.slice(0, INITIAL_SLICE)

  const custHidden = custMatches.length - custList.length
  const prodHidden = prodMatches.length - prodList.length

  return (
    <CommandDialog open={open} onOpenChange={onOpenChange}>
      <CommandInput placeholder="Search modules, customers, products, quick actions…" />
      <CommandList>
        <CommandEmpty>No matches found.</CommandEmpty>

        <CommandGroup heading="Quick Actions">
          {QUICK_ACTIONS.map((a) => {
            const Icon = a.icon
            return (
              <CommandItem
                key={a.id}
                value={`quick ${a.label} ${a.hint}`}
                onSelect={() => handleQuickAction(a.id)}
              >
                <Icon className="mr-2 h-4 w-4 shrink-0 text-primary" />
                <div className="flex flex-col leading-tight">
                  <span className="text-sm font-medium">{a.label}</span>
                  <span className="text-[11px] text-muted-foreground">{a.hint}</span>
                </div>
                {a.id.startsWith('sales-bill') ||
                a.id === 'purchase' ||
                a.id === 'collection' ? (
                  <Plus className="ml-auto h-3 w-3 text-muted-foreground" />
                ) : null}
              </CommandItem>
            )
          })}
        </CommandGroup>

        <CommandSeparator />

        <CommandGroup heading="Modules">
          {MODULE_COMMANDS.map((m) => {
            const Icon = m.icon
            return (
              <CommandItem
                key={m.key}
                value={`module ${m.label}`}
                onSelect={() => handleModule(m.key)}
              >
                <Icon className="mr-2 h-4 w-4 shrink-0" />
                <span className="text-sm">{m.label}</span>
                <span className="ml-auto text-[10px] text-muted-foreground">{m.group}</span>
              </CommandItem>
            )
          })}
        </CommandGroup>

        {custMatches.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading={`Customers (${custMatches.length})`}>
              {custList.map((c) => (
                <CommandItem
                  key={`cust-${c.id}`}
                  value={`customer ${c.name} ${c.customer_id} ${c.route_area} ${c.phone ?? ''}`}
                  onSelect={() => handleCustomer(c)}
                >
                  <Users className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                  <div className="flex flex-col leading-tight">
                    <span className="text-sm font-medium">{c.name}</span>
                    <span className="text-[11px] text-muted-foreground">
                      {c.customer_id} · {c.route_area}
                      {c.phone ? ` · ${c.phone}` : ''}
                    </span>
                  </div>
                </CommandItem>
              ))}
              {custHidden > 0 && (
                <CommandItem
                  key="cust-show-more"
                  value="show more customers"
                  onSelect={() => setShowAllCust(true)}
                >
                  <Plus className="mr-2 h-4 w-4 shrink-0 text-primary" />
                  <span className="text-sm text-primary">
                    Show {custHidden} more customer{custHidden === 1 ? '' : 's'}
                  </span>
                </CommandItem>
              )}
            </CommandGroup>
          </>
        )}

        {prodMatches.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading={`Products (${prodMatches.length})`}>
              {prodList.map((p) => (
                <CommandItem
                  key={`prod-${p.id}`}
                  value={`product ${p.name} ${p.sku} ${p.company_name}`}
                  onSelect={() => handleProduct(p)}
                >
                  <Package className="mr-2 h-4 w-4 shrink-0 text-muted-foreground" />
                  <div className="flex flex-col leading-tight">
                    <span className="text-sm font-medium">{p.name}</span>
                    <span className="text-[11px] text-muted-foreground">
                      {p.sku} · {p.company_name}
                    </span>
                  </div>
                </CommandItem>
              ))}
              {prodHidden > 0 && (
                <CommandItem
                  key="prod-show-more"
                  value="show more products"
                  onSelect={() => setShowAllProd(true)}
                >
                  <Plus className="mr-2 h-4 w-4 shrink-0 text-primary" />
                  <span className="text-sm text-primary">
                    Show {prodHidden} more product{prodHidden === 1 ? '' : 's'}
                  </span>
                </CommandItem>
              )}
            </CommandGroup>
          </>
        )}
      </CommandList>
    </CommandDialog>
  )
}
