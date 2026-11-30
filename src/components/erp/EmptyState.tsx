'use client'

import { cn } from '@/lib/utils'

// ============================================================================
// Skeleton components — used while Dexie useLiveQuery is still resolving
// (undefined) to prevent loading-flash of ₹0.00 totals and false empty states.
// ============================================================================

export function CardSkeleton({ className }: { className?: string }) {
  return (
    <div className={cn('rounded-md border border-border bg-card p-4', className)}>
      <div className="h-3 w-20 animate-pulse rounded bg-muted"></div>
      <div className="mt-2 h-6 w-28 animate-pulse rounded bg-muted"></div>
      <div className="mt-2 h-3 w-16 animate-pulse rounded bg-muted"></div>
    </div>
  )
}

export function TableSkeleton({
  rows = 6,
  cols = 7,
  className,
}: {
  rows?: number
  cols?: number
  className?: string
}) {
  return (
    <div className={cn('rounded-md border border-border', className)}>
      <div className="border-b border-border bg-muted/30 px-3 py-2">
        <div className="flex gap-2">
          {Array.from({ length: cols }).map((_, i) => (
            <div
              key={i}
              className="h-3 animate-pulse rounded bg-muted"
              style={{ flex: 1, maxWidth: `${100 / cols}%` }}
            />
          ))}
        </div>
      </div>
      {Array.from({ length: rows }).map((_, r) => (
        <div key={r} className="border-b border-border px-3 py-2.5">
          <div className="flex gap-2">
            {Array.from({ length: cols }).map((_, c) => (
              <div
                key={c}
                className="h-3 animate-pulse rounded bg-muted"
                style={{ flex: 1, maxWidth: `${100 / cols}%` }}
              />
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

// ============================================================================
// Enhanced EmptyState — supports "filtered to 0" with Reset button
// ============================================================================

interface EmptyStateProps {
  title: string
  description?: string
  icon?: React.ReactNode
  action?: React.ReactNode
  className?: string
}

export function EmptyState({
  title,
  description,
  icon,
  action,
  className,
}: EmptyStateProps) {
  return (
    <div
      className={cn(
        'flex flex-col items-center justify-center gap-3 rounded-lg border border-dashed border-border bg-muted/30 px-6 py-12 text-center',
        className
      )}
    >
      {icon && (
        <div className="grid h-12 w-12 place-items-center rounded-full bg-muted text-muted-foreground">
          {icon}
        </div>
      )}
      <div>
        <div className="text-sm font-semibold text-foreground">{title}</div>
        {description && (
          <div className="mt-1 text-xs text-muted-foreground">{description}</div>
        )}
      </div>
      {action}
    </div>
  )
}

// ============================================================================
// SmartEmptyState — shows "filtered to 0" with Reset button when
// totalUnfilteredCount > 0, or "No records yet" when totalUnfilteredCount === 0.
// ============================================================================

interface SmartEmptyStateProps {
  totalUnfilteredCount: number
  filteredCount: number
  isLoading?: boolean
  icon?: React.ReactNode
  entityName?: string // e.g. "invoices", "customers", "products"
  onReset?: () => void
  className?: string
}

export function SmartEmptyState({
  totalUnfilteredCount,
  filteredCount,
  isLoading = false,
  icon,
  entityName = 'records',
  onReset,
  className,
}: SmartEmptyStateProps) {
  // While loading, show nothing (the parent should show skeletons)
  if (isLoading) return null

  // No records at all
  if (totalUnfilteredCount === 0) {
    return (
      <EmptyState
        title={`No ${entityName} yet`}
        description={`Add your first ${entityName.replace(/s$/, '')} to get started.`}
        icon={icon}
        className={className}
      />
    )
  }

  // Records exist but filtered to 0
  return (
    <EmptyState
      title="No records match your filters"
      description={`Showing 0 of ${totalUnfilteredCount} total ${entityName}. Try adjusting or clearing your filters.`}
      icon={icon}
      action={
        onReset && (
          <button
            onClick={onReset}
            className="mt-2 rounded-md bg-primary px-4 py-2 text-xs font-medium text-primary-foreground hover:opacity-90"
          >
            Reset All Filters
          </button>
        )
      }
      className={className}
    />
  )
}

// ============================================================================
// PageHeader (unchanged — kept here for backward compatibility)
// ============================================================================

interface PageHeaderProps {
  title: string
  description?: string
  actions?: React.ReactNode
  className?: string
}

export function PageHeader({
  title,
  description,
  actions,
  className,
}: PageHeaderProps) {
  return (
    <div
      className={cn(
        'mb-4 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between',
        className
      )}
    >
      <div>
        <h2 className="text-lg font-semibold tracking-tight text-foreground">
          {title}
        </h2>
        {description && (
          <p className="text-sm text-muted-foreground">{description}</p>
        )}
      </div>
      {actions && <div className="flex flex-wrap gap-2">{actions}</div>}
    </div>
  )
}
