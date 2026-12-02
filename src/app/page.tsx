'use client'

import { useEffect, useState, useCallback } from 'react'
import { BackupService, SaleService } from '@/lib/services/repository'
import { pullFromServer, isDataStale } from '@/lib/services/sync'
import type { LucideIcon } from 'lucide-react'
import {
  LayoutDashboard,
  Package,
  Users,
  Truck,
  Receipt,
  BookOpen,
  Wallet,
  Warehouse,
  FileText,
  CalendarRange,
  Settings,
  Menu,
  X,
  AlertTriangle,
  Undo2,
  Recycle,
  PanelLeftClose,
  PanelLeftOpen,
  PackageSearch,
  ClipboardList,
  FileSpreadsheet,
  Plus,
  Search,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { Dashboard } from '@/components/erp/modules/Dashboard'
import { ProductMaster } from '@/components/erp/modules/ProductMaster'
import { CustomerMaster } from '@/components/erp/modules/CustomerMaster'
import { PurchaseEntry } from '@/components/erp/modules/PurchaseEntry'
import { SalesBill } from '@/components/erp/modules/SalesBill'
import { SalesLedger } from '@/components/erp/modules/SalesLedger'
import { Collections } from '@/components/erp/modules/Collections'
import { Inventory } from '@/components/erp/modules/Inventory'
import { GstReports } from '@/components/erp/modules/GstReports'
import { MonthlyBillSummary } from '@/components/erp/modules/MonthlyBillSummary'
import { ProductWiseSales } from '@/components/erp/modules/ProductWiseSales'
import { RouteSheet } from '@/components/erp/modules/RouteSheet'
import { Settings as SettingsModule } from '@/components/erp/modules/Settings'
import { Damages } from '@/components/erp/modules/Damages'
import { StockReturns } from '@/components/erp/modules/StockReturns'
import { SyncStatusBadge } from '@/components/erp/SyncStatusBadge'
import { RecycleBin } from '@/components/erp/modules/RecycleBin'
import { GodownPickList } from '@/components/erp/modules/GodownPickList'
import { RateList } from '@/components/erp/modules/RateList'
import { CommandPalette } from '@/components/erp/CommandPalette'
import { ConfirmDialogProvider } from '@/components/erp/ConfirmDialog'
import { useProducts, useCustomers } from '@/lib/hooks/use-erp'

export type ModuleKey =
  | 'dashboard'
  | 'products'
  | 'customers'
  | 'purchases'
  | 'billing'
  | 'sales-ledger'
  | 'collections'
  | 'inventory'
  | 'damages'
  | 'returns'
  | 'gst-reports'
  | 'monthly-bills'
  | 'product-sales'
  | 'route-sheet'
  | 'recycle-bin'
  | 'settings'

interface NavItem {
  key: ModuleKey
  label: string
  icon: LucideIcon
  group?: string
}

const NAV_ITEMS: NavItem[] = [
  { key: 'dashboard', label: 'Dashboard', icon: LayoutDashboard, group: 'Overview' },
  { key: 'products', label: 'Product Master', icon: Package, group: 'Masters' },
  { key: 'customers', label: 'Customer Master', icon: Users, group: 'Masters' },
  { key: 'purchases', label: 'Purchase Entry', icon: Truck, group: 'Transactions' },
  { key: 'billing', label: 'Sales Bill (POS)', icon: Receipt, group: 'Transactions' },
  { key: 'sales-ledger', label: 'Sales Ledger', icon: BookOpen, group: 'Transactions' },
  { key: 'collections', label: 'Collection & Dues', icon: Wallet, group: 'Transactions' },
  { key: 'inventory', label: 'Inventory Ledger', icon: Warehouse, group: 'Stock' },
  { key: 'damages', label: 'Damage & Adjustment', icon: AlertTriangle, group: 'Stock' },
  { key: 'returns', label: 'Stock Returns', icon: Undo2, group: 'Stock' },
  { key: 'gst-reports', label: 'GST & Tax Reports', icon: FileText, group: 'Reports' },
  { key: 'monthly-bills', label: 'Monthly Bill Summary', icon: CalendarRange, group: 'Reports' },
  { key: 'product-sales', label: 'Product-Wise Sales', icon: PackageSearch, group: 'Reports' },
  { key: 'route-sheet', label: 'Route Load & Collection', icon: Truck, group: 'Reports' },
  { key: 'recycle-bin', label: 'Recycle Bin', icon: Recycle, group: 'System' },
  { key: 'settings', label: 'Settings & Backup', icon: Settings, group: 'System' },
]

export default function Home() {
  const [active, setActive] = useState<ModuleKey>('dashboard')
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [booted, setBooted] = useState(false)

  // ---- Universal Editable Bill — edit-sale navigation state ----
  // When the user clicks Edit on a saved invoice in SalesLedger, we set
  // editSaleId and switch the active module to 'billing'. SalesBill loads
  // the sale via SaleService.get(editSaleId) and saves via .update().
  // On save (or Cancel), editSaleId is cleared and the user returns to the
  // ledger (or stays on billing for a fresh new bill).
  const [editSaleId, setEditSaleId] = useState<number | null>(null)

  // ---- Godown Pick List + Rate List modals ----
  // Mounted at the app root so they can be opened from the header quick-action
  // bar OR from inside SalesLedger / ProductMaster OR from the Ctrl+K palette.
  const [pickListOpen, setPickListOpen] = useState(false)
  const [rateListOpen, setRateListOpen] = useState(false)
  const [pickListInitialDate, setPickListInitialDate] = useState<string | undefined>(undefined)

  // ---- Ctrl+K Command Palette ----
  const [commandOpen, setCommandOpen] = useState(false)

  // Live product + customer data for the command palette's search index.
  // useLiveQuery hooks resolve once IndexedDB is ready; until then they're
  // undefined and the palette just shows modules + quick actions.
  const products = useProducts()
  const customers = useCustomers()

  // ---- Desktop sidebar collapse (Upgrade 1) ----
  // Persisted in localStorage so the user's preference survives page refresh.
  // Default: expanded (false). When collapsed, the sidebar slides out on
  // desktop too (not just mobile), and the main content area expands to
  // 100% viewport width via the `main-content-fullwidth` class.
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)

  // Hydrate the collapsed state from localStorage on first mount.
  useEffect(() => {
    try {
      const saved = localStorage.getItem('matri.sidebar.collapsed')
      if (saved === 'true') setSidebarCollapsed(true)
    } catch {
      // localStorage may be disabled (private mode, etc.) — silently ignore.
    }
  }, [])

  // Persist on change.
  useEffect(() => {
    try {
      localStorage.setItem(
        'matri.sidebar.collapsed',
        String(sidebarCollapsed)
      )
    } catch {
      // Silently ignore — UI still works without persistence.
    }
  }, [sidebarCollapsed])

  // ---- Global Ctrl+K / Cmd+K hotkey → open the Command Palette ----
  // Registered at the document level so it works in any module. We swallow
  // the default browser behavior (Ctrl+K often opens a quick-search bar in
  // Chromium-based browsers) so our palette gets the keystroke cleanly.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCommandOpen((v) => !v)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // ---- Quick-action handler (used by the header pills AND the palette) ----
  const onQuickAction = useCallback(
    (action: 'godown-pick-list' | 'rate-list' | 'sales-bill' | 'purchase' | 'collection') => {
      switch (action) {
        case 'godown-pick-list':
          setPickListInitialDate(undefined)
          setPickListOpen(true)
          break
        case 'rate-list':
          setRateListOpen(true)
          break
        case 'sales-bill':
          setEditSaleId(null)
          setActive('billing')
          break
        case 'purchase':
          setActive('purchases')
          break
        case 'collection':
          setActive('collections')
          break
      }
    },
    []
  )

  useEffect(() => {
    ;(async () => {
      // ---- Multi-device boot sequence (2-Way Sync) ----
      // 1. Check if local IndexedDB has been initialized before (meta `seeded` flag).
      // 2. If NOT seeded (truly first launch on this device):
      //    a. Try pulling real data from Turso first.
      //    b. If pull succeeds (server has data), use it — skip seeding.
      //    c. If pull fails (server unreachable or empty), fall back to local seed.
      // 3. If already seeded (returning visitor):
      //    a. Check if the last pull is stale (> 5 minutes ago, or never).
      //    b. If stale, trigger a background pull to get the latest cloud data
      //       (e.g. new sales pushed by Laptop 1 while Laptop 2 was closed).
      //       The pull has conflict protection — it won't overwrite local
      //       unsynced edits.

      try {
        // Check the meta flag — has this device been initialized before?
        const { db } = await import('@/lib/db/dexie')
        const alreadySeeded = await db.meta.get('seeded')

        if (!alreadySeeded?.value) {
          // First launch on this device — try pulling from server first.
          console.log('[boot] First launch — attempting pull from server...')
          const pullResult = await pullFromServer()

          if (pullResult.ok && pullResult.totalRecords > 0) {
            console.log('[boot] Pulled', pullResult.totalRecords, 'records from server. Skipping seed.')
            // Store lastPullAt so the staleness check works on next boot.
            await db.meta.put({ key: 'lastPullAt', value: new Date().toISOString() })
          } else {
            console.log('[boot] Pull failed or server empty. Falling back to local seed.')
            await BackupService.seedIfEmpty()
          }
        } else {
          // Already initialized — IndexedDB is the source of truth for this device.
          // But check if the data is STALE: if the last pull was > 5 minutes ago
          // (or never), trigger a background pull to get the latest cloud changes
          // from other devices. This is the core of 2-way multi-device sync.
          const stale = await isDataStale(5 * 60 * 1000) // 5 minutes
          if (stale) {
            console.log('[boot] Data is stale (last pull > 5 min ago). Triggering background pull...')
            // Fire-and-forget — don't block the boot. The user sees their local
            // data immediately, and the pull updates IndexedDB in the background.
            // The live-query hooks (useProducts, useSales, etc.) will re-render
            // automatically when IndexedDB updates.
            pullFromServer()
              .then((result) => {
                if (result.ok) {
                  console.log('[boot] Background pull complete:', result.totalRecords, 'records')
                  // Update lastPullAt in the meta table.
                  db.meta.put({ key: 'lastPullAt', value: new Date().toISOString() })
                } else {
                  console.warn('[boot] Background pull failed:', result.error)
                }
              })
              .catch((e) => {
                console.warn('[boot] Background pull error:', e?.message ?? e)
              })
          } else {
            console.log('[boot] Data is fresh (last pull < 5 min ago). Skipping background pull.')
          }
        }
      } catch (e) {
        // If anything goes wrong (DB not open, network error, etc.),
        // fall back to seeding so the app at least has some data to show.
        console.warn('[boot] Initialization error, falling back to seed:', e)
        try {
          await BackupService.seedIfEmpty()
        } catch (seedErr) {
          console.warn('[boot] Seed also failed:', seedErr)
        }
      }

      // ---- Auto-dedup ghost sale_items on every startup ----
      // Past edits before the soft-delete fix left duplicate ghost rows on
      // some invoices. Running deduplicateSaleItems() on startup (after the
      // pull completes) ensures all bills and ProductWiseSales immediately
      // reflect clean, non-duplicated quantities without requiring manual
      // action. Fire-and-forget — never blocks the boot. Idempotent: running
      // it twice does nothing the second time.
      SaleService.deduplicateSaleItems()
        .then((result) => {
          if (result.ghostsRemoved > 0) {
            console.log(
              `[boot] Auto-dedup: removed ${result.ghostsRemoved} ghost item(s) across ${result.salesRecomputed} invoice(s).`
            )
          }
        })
        .catch((e) => {
          console.warn('[boot] Auto-dedup failed:', e?.message ?? e)
        })

      // ---- One-time automatic stock reconciliation ----
      // Corrects stock drift caused by the old Math.max(0,...) clamps.
      // Runs once per device (guarded by localStorage flag).
      try {
        const reconciled = localStorage.getItem('erp_stock_reconciled_v1')
        if (!reconciled) {
          const { InventoryService } = await import('@/lib/services/repository')
          InventoryService.reconcileAllProductStock()
            .then((result) => {
              if (result.repairedCount > 0) {
                console.log(
                  `[boot] Stock reconciliation: repaired ${result.repairedCount} of ${result.totalProducts} product(s).`
                )
              }
              localStorage.setItem('erp_stock_reconciled_v1', 'true')
            })
            .catch((e) => {
              console.warn('[boot] Stock reconciliation failed:', e?.message ?? e)
            })
        }
      } catch {
        // localStorage may be disabled — silently skip
      }

      setBooted(true)
    })()
  }, [])

  // Group nav items
  const groups = NAV_ITEMS.reduce<Record<string, NavItem[]>>((acc, item) => {
    const g = item.group ?? 'Main'
    if (!acc[g]) acc[g] = []
    acc[g].push(item)
    return acc
  }, {})

  // Handler that opens the Godown Pick List with a date pre-filled (called
  // from SalesLedger's "Godown Pick List" button — passes the active DSR date).
  const openPickListFromDate = useCallback((date?: string) => {
    setPickListInitialDate(date)
    setPickListOpen(true)
  }, [])

  const renderModule = () => {
    switch (active) {
      case 'dashboard':
        return <Dashboard onNavigate={setActive} />
      case 'products':
        return <ProductMaster onOpenRateList={() => setRateListOpen(true)} />
      case 'customers':
        return <CustomerMaster />
      case 'purchases':
        return <PurchaseEntry />
      case 'billing':
        return (
          <SalesBill
            editSaleId={editSaleId}
            onEditDone={() => {
              setEditSaleId(null)
              setActive('sales-ledger')
            }}
          />
        )
      case 'sales-ledger':
        return (
          <SalesLedger
            onEditSale={(saleId) => {
              setEditSaleId(saleId)
              setActive('billing')
            }}
            onOpenPickList={openPickListFromDate}
          />
        )
      case 'collections':
        return <Collections />
      case 'inventory':
        return <Inventory />
      case 'damages':
        return <Damages />
      case 'returns':
        return <StockReturns />
      case 'gst-reports':
        return <GstReports />
      case 'monthly-bills':
        return <MonthlyBillSummary />
      case 'product-sales':
        return <ProductWiseSales />
      case 'route-sheet':
        return <RouteSheet />
      case 'recycle-bin':
        return <RecycleBin />
      case 'settings':
        return <SettingsModule />
      default:
        return <Dashboard onNavigate={setActive} />
    }
  }

  if (!booted) {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="flex flex-col items-center gap-3 text-muted-foreground">
          <div className="h-10 w-10 animate-spin rounded-full border-2 border-primary border-t-transparent" />
          <p className="text-sm">Loading offline ERP database...</p>
        </div>
      </div>
    )
  }

  return (
    <ConfirmDialogProvider>
    <div className="flex min-h-screen bg-background">
      {/* ---------- Sidebar ---------- */}
      {/*
        Sticky full-height sidebar (desktop) + drawer (mobile).

        - Mobile (below lg): drawer pattern with overlay (unchanged). The
          aside uses `fixed inset-y-0 left-0 z-50` so it floats above the
          page and slides in/out via -translate-x-full / translate-x-0.
        - Desktop (lg+): the aside is `sticky top-0 h-screen overflow-y-auto
          shrink-0` so it pins to the viewport while the main content area
          scrolls independently. This eliminates the huge blank white column
          that appeared on long pages (e.g. Customer Master) when the static
          aside stretched to match the main column's height and the inner
          nav scrolled out of view.

          When `sidebarCollapsed` is true, the aside slides out via
          `-translate-x-full lg:w-0 lg:border-0 lg:overflow-hidden` so it
          no longer occupies layout space, letting the main content expand
          to 100% width (handled by the `main-content-fullwidth` class on
          the inner wrapper).

        The `lg:sticky` + `lg:top-0` + `lg:h-screen` + `lg:overflow-y-auto`
        + `lg:shrink-0` combination is what makes the sidebar stick. The
        mobile `fixed` positioning is preserved by keeping the base classes
        and only switching to sticky at the `lg:` breakpoint.
      */}
      <aside
        className={cn(
          'no-print fixed inset-y-0 left-0 z-50 w-64 transform border-r border-border bg-sidebar transition-all',
          // Mobile drawer: open / closed
          sidebarOpen ? 'translate-x-0' : '-translate-x-full',
          // Desktop: sticky full-height sidebar that pins to the viewport.
          // `lg:static` is intentionally NOT used here — sticky requires the
          // element to remain in normal flow (not fixed) but still be
          // position:sticky, which works because we drop `fixed` at lg:.
          // When collapsed, slide it out and zero its width so it no longer
          // takes layout space.
          sidebarCollapsed
            ? 'lg:sticky lg:top-0 lg:z-40 lg:h-screen lg:w-0 lg:shrink-0 lg:-translate-x-full lg:border-0 lg:overflow-hidden'
            : 'lg:sticky lg:top-0 lg:z-40 lg:h-screen lg:shrink-0 lg:translate-x-0 lg:overflow-y-auto'
        )}
      >
        <div className="flex h-16 items-center gap-2 border-b border-sidebar-border px-5">
          <div className="grid h-9 w-9 place-items-center rounded-lg bg-primary text-primary-foreground">
            <Warehouse className="h-5 w-5" />
          </div>
          <div className="leading-tight">
            <div className="text-sm font-semibold text-sidebar-foreground">
              MATRI ENTERPRISE
            </div>
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="ml-auto lg:hidden"
            onClick={() => setSidebarOpen(false)}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>

        <nav className="scrollbar-thin h-[calc(100vh-4rem)] overflow-y-auto px-3 py-4">
          {Object.entries(groups).map(([group, items]) => (
            <div key={group} className="mb-5">
              <div className="mb-1 px-3 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
                {group}
              </div>
              <ul className="space-y-0.5">
                {items.map((item) => {
                  const Icon = item.icon
                  const isActive = active === item.key
                  return (
                    <li key={item.key}>
                      <button
                        onClick={() => {
                          // Clear the edit-sale context when the user manually
                          // navigates to the billing module via the sidebar —
                          // clicking "Sales Bill (POS)" should start a fresh
                          // new bill, not edit the previously-loaded invoice.
                          if (item.key === 'billing') {
                            setEditSaleId(null)
                          }
                          setActive(item.key)
                          setSidebarOpen(false)
                        }}
                        className={cn(
                          'flex w-full items-center gap-3 rounded-md px-3 py-2 text-sm transition-colors',
                          isActive
                            ? 'bg-primary text-primary-foreground shadow-sm'
                            : 'text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground'
                        )}
                      >
                        <Icon className="h-4 w-4 shrink-0" />
                        <span className="truncate">{item.label}</span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
        </nav>
      </aside>

      {/* overlay when mobile sidebar open */}
      {sidebarOpen && (
        <div
          className="no-print fixed inset-0 z-40 bg-black/40 lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* ---------- Main content ---------- */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="no-print sticky top-0 z-30 flex h-16 items-center gap-3 border-b border-border bg-background/95 px-4 backdrop-blur lg:px-6">
          {/* Mobile: open drawer (existing) */}
          <Button
            variant="ghost"
            size="icon"
            className="lg:hidden"
            onClick={() => setSidebarOpen(true)}
          >
            <Menu className="h-5 w-5" />
          </Button>
          {/* Desktop: collapse / expand sidebar toggle (Upgrade 1) */}
          <Button
            variant="ghost"
            size="icon"
            className="hidden lg:inline-flex"
            onClick={() => setSidebarCollapsed((v) => !v)}
            title={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          >
            {sidebarCollapsed ? (
              <PanelLeftOpen className="h-5 w-5" />
            ) : (
              <PanelLeftClose className="h-5 w-5" />
            )}
          </Button>
          <div className="min-w-0">
            <h1 className="truncate text-base font-semibold capitalize text-foreground">
              {NAV_ITEMS.find((n) => n.key === active)?.label}
            </h1>
            <p className="truncate text-xs text-muted-foreground">
              {NAV_ITEMS.find((n) => n.key === active)?.group}
            </p>
          </div>
          <div className="ml-auto flex items-center gap-2">
            {/* ---- Quick-action pills (compact, hidden on small screens) ---- */}
            <div className="hidden xl:flex items-center gap-1.5">
              <Button
                variant="outline"
                size="sm"
                className="h-8 px-2.5 text-xs"
                onClick={() => onQuickAction('sales-bill')}
                title="Open Sales Bill (POS)"
              >
                <Plus className="mr-1 h-3 w-3" /> Sales Bill
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-8 px-2.5 text-xs"
                onClick={() => onQuickAction('purchase')}
                title="Open Purchase Entry"
              >
                <Plus className="mr-1 h-3 w-3" /> Purchase
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-8 px-2.5 text-xs"
                onClick={() => onQuickAction('collection')}
                title="Open Collection & Dues"
              >
                <Plus className="mr-1 h-3 w-3" /> Collection
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="h-8 px-2.5 text-xs"
                onClick={() => onQuickAction('godown-pick-list')}
                title="Open Godown Pick List / Load Sheet"
              >
                <ClipboardList className="mr-1 h-3 w-3" /> Pick List
              </Button>
            </div>
            {/* ---- Ctrl+K Command Palette trigger ---- */}
            <Button
              variant="outline"
              size="sm"
              className="h-8 px-2.5 text-xs"
              onClick={() => setCommandOpen(true)}
              title="Open Command Palette (Ctrl+K)"
            >
              <Search className="mr-1 h-3 w-3" />
              <span className="hidden sm:inline">Search</span>
              <kbd className="ml-1.5 hidden rounded bg-muted px-1 py-0.5 text-[10px] font-mono sm:inline">⌘K</kbd>
            </Button>
            <SyncStatusBadge />
          </div>
        </header>

        <main className="flex-1 p-4 lg:p-6">
          {/*
            Upgrade 1: when sidebar is collapsed, drop the max-width constraint
            so modules (Sales, Ledger, Inventory, Reports) can use the full
            viewport width. The `main-content-fullwidth` class is defined in
            globals.css to override `max-w-7xl` with `max-width: 100%`.
          */}
          <div
            className={cn(
              'mx-auto',
              sidebarCollapsed ? 'main-content-fullwidth' : 'max-w-7xl'
            )}
          >
            {renderModule()}
          </div>
        </main>
      </div>

      {/* ---- App-root modals (mounted once so they can open from anywhere) ---- */}
      <CommandPalette
        open={commandOpen}
        onOpenChange={setCommandOpen}
        onNavigate={(key) => {
          if (key === 'billing') setEditSaleId(null)
          setActive(key)
        }}
        onQuickAction={onQuickAction}
        customers={customers}
        products={products}
      />
      <GodownPickList
        open={pickListOpen}
        onOpenChange={setPickListOpen}
        initialDate={pickListInitialDate}
      />
      <RateList
        open={rateListOpen}
        onOpenChange={setRateListOpen}
      />
    </div>
    </ConfirmDialogProvider>
  )
}
