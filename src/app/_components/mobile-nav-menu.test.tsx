// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'

import { MobileNavMenu } from './mobile-nav-menu'

const items = [
  { href: '/pricing', label: 'Pricing' },
  { href: '/docs', label: 'Docs' },
  { href: '/login', label: 'Log in' },
]

function openMenu() {
  fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }))
}

// jsdom cannot navigate; cancel the default so link clicks only exercise our handlers.
const cancelNavigation = (event: Event) => event.preventDefault()

beforeEach(() => {
  document.addEventListener('click', cancelNavigation)
})

afterEach(() => {
  cleanup()
  document.removeEventListener('click', cancelNavigation)
  document.documentElement.style.overflow = ''
})

describe('MobileNavMenu', () => {
  it('renders nothing but the toggle while closed', () => {
    render(<MobileNavMenu items={items} />)

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTestId('mobile-nav-backdrop')).toBeNull()
    expect(document.documentElement.style.overflow).toBe('')
  })

  it('opens a modal drawer over a dimmed, blurred backdrop', () => {
    render(<MobileNavMenu items={items} />)
    openMenu()

    const dialog = screen.getByRole('dialog', { name: 'Site navigation' })
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    for (const item of items) {
      expect(screen.getByRole('link', { name: item.label }).getAttribute('href')).toBe(item.href)
    }

    const backdrop = screen.getByTestId('mobile-nav-backdrop')
    expect(backdrop.className).toContain('bg-black/60')
    expect(backdrop.className).toContain('backdrop-blur-sm')
    expect(backdrop.className).toContain('fixed')
    expect(backdrop.className).toContain('inset-0')
  })

  it('mounts the drawer on <body> so a blurred/transformed nav cannot clip it', () => {
    const { container } = render(
      <nav style={{ backdropFilter: 'blur(16px)' }}>
        <MobileNavMenu items={items} />
      </nav>,
    )
    openMenu()

    const dialog = screen.getByRole('dialog')
    expect(container.contains(dialog)).toBe(false)
    expect(document.body.contains(dialog)).toBe(true)
  })

  it('locks page scroll while open and restores the previous value on close', () => {
    document.documentElement.style.overflow = 'auto'
    render(<MobileNavMenu items={items} />)

    openMenu()
    expect(document.documentElement.style.overflow).toBe('hidden')

    fireEvent.click(screen.getByRole('button', { name: 'Close navigation menu' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.documentElement.style.overflow).toBe('auto')
  })

  it('closes on Escape and returns focus to the toggle', () => {
    render(<MobileNavMenu items={items} />)
    openMenu()

    fireEvent.keyDown(document, { key: 'Escape' })

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.documentElement.style.overflow).toBe('')
    expect(document.activeElement).toBe(
      screen.getByRole('button', { name: 'Open navigation menu' }),
    )
  })

  it('closes when the backdrop is clicked', () => {
    render(<MobileNavMenu items={items} />)
    openMenu()

    fireEvent.click(screen.getByTestId('mobile-nav-backdrop'))

    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('closes after a destination is chosen', () => {
    render(<MobileNavMenu items={items} />)
    openMenu()

    fireEvent.click(screen.getByRole('link', { name: 'Docs' }))

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.documentElement.style.overflow).toBe('')
  })

  it('releases the scroll lock if it unmounts while open', () => {
    const { unmount } = render(<MobileNavMenu items={items} />)
    openMenu()
    expect(document.documentElement.style.overflow).toBe('hidden')

    unmount()

    expect(document.documentElement.style.overflow).toBe('')
  })

  it('renders an optional primary call to action inside the drawer', () => {
    render(<MobileNavMenu items={items} cta={{ href: '/login', label: 'Get Started Free' }} />)
    openMenu()

    expect(screen.getByRole('link', { name: 'Get Started Free' }).getAttribute('href')).toBe('/login')
  })
})
