// ============================================================================
// useEnterNavigation — Global Enter key form navigation hook
// ----------------------------------------------------------------------------
// Pressing Enter inside any <input> or <select> (when a custom dropdown list
// is not actively open) prevents unintended form submission and moves focus to
// the next enabled visible input/select/submit button in tab order.
// Pressing Enter on the final field or action button triggers add-item / save
// (by calling the optional onSubmit callback).
//
// Usage:
//   const { onKeyDown } = useEnterNavigation({ onSubmit: () => save() })
//   <form onKeyDown={onKeyDown}>...</form>
//   // or on individual containers:
//   <div onKeyDown={onKeyDown}>...</div>
// ============================================================================

import { useCallback } from 'react'

interface UseEnterNavigationOptions {
  /** Called when Enter is pressed on the last focusable element (or any element if no next exists). */
  onSubmit?: () => void
}

export function useEnterNavigation({ onSubmit }: UseEnterNavigationOptions = {}) {
  const onKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      // Only handle Enter
      if (e.key !== 'Enter') return

      // Ctrl+Enter / Cmd+Enter is NOT navigation — it is the global "save &
      // print" shortcut handled by the module's own window keydown listener.
      // Without this guard, a single Ctrl+Enter keypress fired BOTH this
      // navigation/submit handler AND the window listener in the same tick,
      // double-calling save() (double-submit duplicate bills).
      if (e.ctrlKey || e.metaKey || e.altKey) return

      const target = e.target as HTMLElement
      // Only intercept on form fields
      const tag = target.tagName.toLowerCase()
      if (tag !== 'input' && tag !== 'select' && tag !== 'textarea') return

      // Skip if target is a textarea (Enter = newline in textareas)
      if (tag === 'textarea') return

      // Skip if target is type="button" or type="submit" (let it click naturally)
      const inputType = (target as HTMLInputElement).type
      if (inputType === 'button' || inputType === 'submit' || inputType === 'reset') return

      // Skip if a Radix/cmdk dropdown is open (aria-expanded on the trigger)
      if (target.getAttribute('aria-expanded') === 'true') return

      // Find all focusable elements in the same form/container
      const container = target.closest('form') || target.closest('[data-enter-scope]') || document.body
      const focusables = Array.from(
        container.querySelectorAll<HTMLElement>(
          'input:not([disabled]):not([type="hidden"]):not([type="file"]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]):not([aria-expanded="true"])'
        )
      ).filter((el) => {
        // Must be visible (offsetParent check — display:none elements have null offsetParent)
        if (!el.offsetParent && el !== document.activeElement) return false
        return true
      })

      const currentIndex = focusables.indexOf(target)
      if (currentIndex === -1) return

      // Check if this is the last focusable (or close to it)
      const next = focusables[currentIndex + 1]
      if (next) {
        // Move focus to the next element
        e.preventDefault()
        next.focus()
        // If it's an input, select all text for quick overwrite
        if (next.tagName.toLowerCase() === 'input') {
          ;(next as HTMLInputElement).select()
        }
      } else {
        // Last field — trigger submit callback
        e.preventDefault()
        onSubmit?.()
      }
    },
    [onSubmit]
  )

  return { onKeyDown }
}
