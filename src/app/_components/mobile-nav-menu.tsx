'use client'

import { useState } from 'react'
import Link from 'next/link'
import { Menu, X } from 'lucide-react'

type NavItem = {
  href: string
  label: string
}

export function MobileNavMenu({
  items,
  breakpointClass = 'md:hidden',
}: {
  items: NavItem[]
  breakpointClass?: string
}) {
  const [open, setOpen] = useState(false)

  return (
    <div className={`relative ${breakpointClass}`}>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        aria-label={open ? 'Close navigation menu' : 'Open navigation menu'}
        className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-[#e8e4de] bg-white text-[#1a1a2e] transition-colors hover:border-[#0d9488]"
      >
        {open ? <X className="h-4 w-4" /> : <Menu className="h-4 w-4" />}
      </button>

      {open && (
        <div className="absolute right-0 top-11 z-50 w-52 rounded-xl border border-[#e8e4de] bg-white p-2 shadow-lg">
          {items.map((item) => (
            <Link
              key={item.href + item.label}
              href={item.href}
              onClick={() => setOpen(false)}
              className="block rounded-lg px-3 py-2 text-sm font-medium text-[#1a1a2e] no-underline transition-colors hover:bg-[#faf8f5] hover:text-[#0d9488]"
            >
              {item.label}
            </Link>
          ))}
        </div>
      )}
    </div>
  )
}
