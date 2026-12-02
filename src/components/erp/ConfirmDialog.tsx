'use client'

// Modal state-reset-on-open pattern triggers react-hooks/set-state-in-effect;
// the busy-flag reset is intentional (stale spinner from a previous session
// shouldn't bleed into the next open).
/* eslint-disable react-hooks/set-state-in-effect */

// ============================================================================
// ConfirmDialog — shared replacement for window.confirm() / alert()
// ----------------------------------------------------------------------------
// A non-blocking, accessible confirmation dialog built on top of the existing
// AlertDialog primitives. Accepts a Promise-returning `onConfirm` so async
// actions (delete sale, fix serials, etc.) can show a "working" state on the
// action button until the promise resolves.
//
// Two usage shapes:
//
//   1. Declarative (controlled):
//        <ConfirmDialog
//          open={open}
//          onOpenChange={setOpen}
//          title="Delete invoice?"
//          description="This will soft-delete…"
//          confirmLabel="Delete"
//          onConfirm={async () => { await SaleService.remove(id) }}
//        />
//
//   2. Imperative (one-liner via the hook):
//        const confirm = useConfirm()
//        const ok = await confirm({
//          title: 'Delete invoice?',
//          description: 'This will soft-delete INV-001.',
//          confirmLabel: 'Delete',
//        })
//        if (ok) await SaleService.remove(id)
// ============================================================================

import { useState, useCallback, createContext, useContext, useRef, useEffect } from 'react'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog'
import { Loader2 } from 'lucide-react'

export interface ConfirmOptions {
  title: string
  description?: string
  confirmLabel?: string
  cancelLabel?: string
  destructive?: boolean
  /** Optional async work to run on confirm. The dialog stays open with a
   *  spinner on the action button until the promise resolves, then closes. */
  onConfirm?: () => Promise<void> | void
}

interface ConfirmDialogProps extends ConfirmOptions {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  destructive = false,
  onConfirm,
}: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false)

  // Reset the busy flag whenever the dialog opens/closes so a stale spinner
  // from a previous session doesn't bleed into the next open.
  useEffect(() => {
    if (!open) setBusy(false)
  }, [open])

  const handleConfirm = async (e: React.MouseEvent) => {
    e.preventDefault()
    if (!onConfirm) {
      onOpenChange(false)
      return
    }
    setBusy(true)
    try {
      await onConfirm()
      onOpenChange(false)
    } catch (err) {
      // Surface the error to the caller's toast handler via console; the
      // caller should wrap onConfirm in its own try/catch for user feedback.
      console.error('[ConfirmDialog] onConfirm threw:', err)
      setBusy(false)
    }
  }

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          {description && (
            <AlertDialogDescription>{description}</AlertDialogDescription>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{cancelLabel}</AlertDialogCancel>
          <AlertDialogAction
            onClick={handleConfirm}
            disabled={busy}
            className={destructive ? 'bg-red-600 hover:bg-red-700 focus:ring-red-600' : ''}
          >
            {busy ? (
              <>
                <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                Working…
              </>
            ) : (
              confirmLabel
            )}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

// ----------------------------------------------------------------------------
// Imperative hook: useConfirm()
// ----------------------------------------------------------------------------
// Mount <ConfirmDialogProvider> once at the app root (e.g. in page.tsx). Any
// child component can then call `const confirm = useConfirm()` and await
// `confirm({...})` to show a one-shot dialog. Returns true when the user
// clicks Confirm, false on Cancel / outside-click / Escape.
// ----------------------------------------------------------------------------

interface ConfirmContextValue {
  confirm: (opts: ConfirmOptions) => Promise<boolean>
}

const ConfirmContext = createContext<ConfirmContextValue | null>(null)

export function ConfirmDialogProvider({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<(ConfirmOptions & { open: boolean }) | null>(null)
  const resolverRef = useRef<((ok: boolean) => void) | null>(null)

  const confirm = useCallback((opts: ConfirmOptions) => {
    return new Promise<boolean>((resolve) => {
      resolverRef.current = resolve
      setState({ ...opts, open: true })
    })
  }, [])

  const handleOpenChange = useCallback((open: boolean) => {
    if (!open) {
      // Resolve the pending promise with false (Cancel / outside-click / Esc)
      resolverRef.current?.(false)
      resolverRef.current = null
      setState((s) => (s ? { ...s, open: false } : null))
    }
  }, [])

  const handleConfirm = useCallback(async () => {
    if (!state) return
    try {
      if (state.onConfirm) {
        await state.onConfirm()
      }
      resolverRef.current?.(true)
    } catch (err) {
      console.error('[useConfirm] onConfirm threw:', err)
      resolverRef.current?.(false)
    } finally {
      resolverRef.current = null
      setState((s) => (s ? { ...s, open: false } : null))
    }
  }, [state])

  return (
    <ConfirmContext.Provider value={{ confirm }}>
      {children}
      {state && (
        <ConfirmDialog
          open={state.open}
          onOpenChange={handleOpenChange}
          title={state.title}
          description={state.description}
          confirmLabel={state.confirmLabel}
          cancelLabel={state.cancelLabel}
          destructive={state.destructive}
          onConfirm={handleConfirm}
        />
      )}
    </ConfirmContext.Provider>
  )
}

export function useConfirm(): (opts: ConfirmOptions) => Promise<boolean> {
  const ctx = useContext(ConfirmContext)
  if (!ctx) {
    // Graceful fallback when no provider is mounted — returns true so the
    // caller's action proceeds (matches old window.confirm() default-allow
    // behavior in non-React-root contexts like tests).
    return async () => true
  }
  return ctx.confirm
}
