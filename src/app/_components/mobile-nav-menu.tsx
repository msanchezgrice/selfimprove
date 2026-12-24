'use client'

import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import { ArrowRight, ChevronRight, Menu, X } from 'lucide-react'

type NavItem = {
  href: string
  label: string
}

const FOCUSABLE = 'a[href], button:not([disabled])'

/**
 * Mobile navigation: a toggle that opens a modal sheet over a dimmed backdrop.
 *
 * The sheet is portalled to <body> on purpose. The marketing nav uses
 * `backdrop-filter`, which makes it the containing block for any `fixed`
 * descendant — rendered in place, the sheet and its backdrop would be clipped
 * to the nav bar and bleed over the hero instead of covering the page.
 */
export function MobileNavMenu({
  items,
  breakpointClass = 'md:hidden',
  cta,
}: {
  items: NavItem[]
  breakpointClass?: string
  cta?: NavItem
}) {
  const [open, setOpen] = useState(false)
  const dialogId = useId()
  const toggleRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  const close = useCallback((restoreFocus = true) => {
    setOpen(false)
    if (restoreFocus) toggleRef.current?.focus()
  }, [])

  // Lock page scroll while the sheet is open; always restore on close/unmount.
  useEffect(() => {
    if (!open) return
    const root = document.documentElement
    const previousOverflow = root.style.overflow
    root.style.overflow = 'hidden'
    return () => {
      root.style.overflow = previousOverflow
    }
  }, [open])

  // Keyboard: Escape closes, Tab stays inside the sheet.
  useEffect(() => {
    if (!open) return
    closeRef.current?.focus()

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
        return
      }
      if (event.key !== 'Tab') return
      const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE)
      if (!focusable || focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      if (event.shiftKey && (active === first || !dialogRef.current?.contains(active))) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (active === last || !dialogRef.current?.contains(active))) {
        event.preventDefault()
        first.focus()
      }
    }

    // If the viewport grows past the breakpoint the toggle is hidden by CSS;
    // close so the page is never left scroll-locked behind an orphaned sheet.
    const onResize = () => {
      const toggle = toggleRef.current
      if (toggle && window.getComputedStyle(toggle).display === 'none') close(false)
    }

    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('resize', onResize)
    }
  }, [open, close])

  return (
    <div className={breakpointClass}>
      <button
        ref={toggleRef}
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        aria-label="Open navigation menu"
        className="inline-flex h-10 w-10 items-center justify-center rounded-lg border border-[#e8e4de] bg-white text-[#1a1a2e] transition-colors hover:border-[#0d9488] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0d9488]"
      >
        <Menu className="h-5 w-5" aria-hidden="true" />
      </button>

      {open &&
        createPortal(
          <>
            <div
              data-testid="mobile-nav-backdrop"
              aria-hidden="true"
              onClick={() => close()}
              className="mobile-nav-backdrop fixed inset-0 z-[60] bg-black/60 backdrop-blur-sm"
            />
            <div
              ref={dialogRef}
              id={dialogId}
              role="dialog"
              aria-modal="true"
              aria-label="Site navigation"
              className="mobile-nav-sheet fixed inset-x-3 top-3 z-[70] max-h-[calc(100dvh-1.5rem)] overflow-y-auto overscroll-contain rounded-2xl border border-[#e8e4de] bg-white shadow-2xl shadow-black/25"
            >
              <div className="flex items-center justify-between border-b border-[#f0ece6] py-3 pl-5 pr-3">
                <span className="text-lg font-bold tracking-tight text-[#1a1a2e]">
                  Ships <span className="text-[#0d9488]">Itself</span>
                </span>
                <button
                  ref={closeRef}
                  type="button"
                  onClick={() => close()}
                  aria-label="Close navigation menu"
                  className="inline-flex h-11 w-11 items-center justify-center rounded-lg text-[#5c5750] transition-colors hover:bg-[#faf8f5] hover:text-[#1a1a2e] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0d9488]"
                >
                  <X className="h-5 w-5" aria-hidden="true" />
                </button>
              </div>

              <nav aria-label="Mobile" className="p-2">
                {items.map((item) => (
                  <Link
                    key={item.href + item.label}
                    href={item.href}
                    onClick={() => close(false)}
                    className="flex min-h-12 items-center justify-between rounded-xl px-4 py-3 text-base font-medium text-[#1a1a2e] no-underline transition-colors hover:bg-[#faf8f5] hover:text-[#0d9488] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[#0d9488] active:bg-[#f5f0eb]"
                  >
                    {item.label}
                    <ChevronRight className="h-4 w-4 text-[#b8b2aa]" aria-hidden="true" />
                  </Link>
                ))}
              </nav>

              {cta && (
                <div className="border-t border-[#f0ece6] p-4">
                  <Link
                    href={cta.href}
                    onClick={() => close(false)}
                    className="flex min-h-12 items-center justify-center gap-2 rounded-xl bg-[#0d9488] px-4 py-3 text-base font-semibold text-white no-underline transition-colors hover:bg-[#0f766e] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#0d9488]"
                  >
                    {cta.label}
                    <ArrowRight className="h-4 w-4" aria-hidden="true" />
                  </Link>
                </div>
              )}
            </div>
          </>,
          document.body,
        )}
    </div>
  )
}
