'use client'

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

import { useEffect } from 'react'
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
  Search,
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

export function CommandPalette({
  open,
  onOpenChange,
  onNavigate,
  onQuickAction,
  customers,
  products,
}: CommandPaletteProps) {
  // Auto-focus the search input when the palette opens (CommandDialog does
  // this internally; we just need to make sure Esc closes it cleanly).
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

  const handleModule = (key: ModuleKey) => {
    onNavigate(key)
    onOpenChange(false)
  }
  const handleQuickAction = (id: QuickAction['id']) => {
    onQuickAction(id)
    onOpenChange(false)
  }
  const handleCustomer = (c: Customer) => {
    // Navigate to the Customer Master module so the operator can edit the
    // picked customer there (the existing module filters by search).
    onNavigate('customers')
    onOpenChange(false)
    // Defer the search-state update so the module mounts first; the
    // CustomerMaster component reads `?q=`-style state from a ref we don't
    // own here, so we just land on the module and let the operator search
    // manually. (Keeps this component dependency-free.)
    void c
  }
  const handleProduct = (p: Product) => {
    onNavigate('products')
    onOpenChange(false)
    void p
  }

  // Slice to keep the palette snappy — top 6 matches per group.
  const custList = (customers ?? []).slice(0, 6)
  const prodList = (products ?? []).slice(0, 6)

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

        {custList.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Customers">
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
            </CommandGroup>
          </>
        )}

        {prodList.length > 0 && (
          <>
            <CommandSeparator />
            <CommandGroup heading="Products">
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
            </CommandGroup>
          </>
        )}
      </CommandList>
    </CommandDialog>
  )
}
