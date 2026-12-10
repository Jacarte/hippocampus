import { describe, it, expect, afterEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'

import { MemoryRow } from './memory-row.tsx'
import type { AdminMemorySummary } from '../lib/api/types.ts'

/** jsdom has no layout: report the clamped text as overflowing or fitting. */
function stubTextOverflow(overflowing: boolean) {
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => (overflowing ? 200 : 60) })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 60 })
}

afterEach(() => {
  Reflect.deleteProperty(HTMLElement.prototype, 'scrollHeight')
  Reflect.deleteProperty(HTMLElement.prototype, 'clientHeight')
})

function memory(overrides: Partial<AdminMemorySummary> = {}): AdminMemorySummary {
  return {
    memory_id: 'mem-row-1',
    scope: 'user',
    scope_id: 'alice',
    content: 'Short text.',
    metadata: { type: 'decision' },
    popularity: { total_visits: 0, visit_ratio: 0 },
    freshness: {
      last_visited_at: null,
      never_visited: true,
      created_at: '2024-03-15T10:00:00Z',
      decay_half_life_days: null,
      ttl_expires_at: null,
    },
    ...overrides,
  }
}

function renderRow(content: string) {
  return render(
    <ul>
      <MemoryRow memory={memory({ content })} actions={<button type="button">Keep</button>} />
    </ul>,
  )
}

describe('MemoryRow show more toggle', () => {
  it('shows the toggle only when the clamped text overflows, and expands in place', () => {
    stubTextOverflow(true)
    const text = 'A long recalled memory sentence. '.repeat(10).trim()
    renderRow(text)

    const toggle = screen.getByRole('button', { name: 'Show more' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText(text)).toHaveClass('is-clamped')

    fireEvent.click(toggle)

    expect(screen.getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText(text)).not.toHaveClass('is-clamped')
    expect(screen.getByRole('button', { name: 'Show less' })).toHaveFocus()
  })

  it('offers no toggle for text that fits, however long the string is', () => {
    stubTextOverflow(false)
    renderRow('A long recalled memory sentence. '.repeat(10))
    expect(screen.queryByRole('button', { name: /Show (more|less)/ })).not.toBeInTheDocument()
  })

  it('keeps long unbroken ids and text inside the row without a toggle when they fit', () => {
    stubTextOverflow(false)
    const unbroken = 'x'.repeat(400)
    render(
      <ul>
        <MemoryRow memory={memory({ memory_id: unbroken, content: unbroken })} actions={null} />
      </ul>,
    )
    expect(screen.getByText(unbroken)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Show (more|less)/ })).not.toBeInTheDocument()
  })

  it('renders without a selection checkbox when no selection handler is given', () => {
    renderRow('Short.')
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
  })
})

describe('MemoryRow project chip', () => {
  const HASH = 'a3f9c1d2e4b5a6f7c8d9e0f1'

  function renderMeta(overrides: Partial<AdminMemorySummary>) {
    return render(
      <ul>
        <MemoryRow memory={memory(overrides)} actions={null} />
      </ul>,
    )
  }

  it('shows the project name as a chip, with the hash only in its title, and no long scope string', () => {
    renderMeta({
      scope_id: `alice:project:${HASH}`,
      project: { hash: HASH, name: 'hippocampus', source: 'alias' },
    })

    const chip = screen.getByText('hippocampus')
    expect(chip).toHaveAttribute('title', HASH)
    expect(chip).not.toHaveClass('is-muted')
    expect(screen.getByText('u:alice')).toBeInTheDocument()
    expect(screen.queryByText(new RegExp(HASH))).not.toBeInTheDocument()
    expect(screen.queryByText(/:project:/)).not.toBeInTheDocument()
  })

  it('shows an unknown project as its short hash, muted, with the full hash in the title', () => {
    renderMeta({ project: { hash: HASH, name: 'unknown a3f9c1d2', source: 'unknown' } })

    const chip = screen.getByText('a3f9c1d2')
    expect(chip).toHaveClass('is-muted')
    expect(chip).toHaveAttribute('title', HASH)
  })

  it('falls back to the short hash from the scope id when the server sends no project', () => {
    renderMeta({ scope_id: `alice:project:${HASH}`, project: undefined })

    const chip = screen.getByText('a3f9c1d2')
    expect(chip).toHaveClass('is-muted')
    expect(chip).toHaveAttribute('title', HASH)
    expect(screen.getByText('u:alice')).toBeInTheDocument()
  })

  it('cuts a long anchor locator with an ellipsis and keeps the whole locator in the title', () => {
    const locator = `docs/architecture/decisions/2026-11-20-decay-half-life-${'x'.repeat(200)}.md`
    renderMeta({ metadata: { type: 'decision', anchor: { type: 'file', locator } } })

    const chip = screen.getByTitle(`file: ${locator}`)
    expect(chip).toHaveTextContent(`file: ${locator.slice(0, 30)}…`)
  })

  it('leaves a short anchor locator whole, with no ellipsis', () => {
    renderMeta({ metadata: { anchor: { type: 'file', locator: 'src/main.tsx' } } })

    expect(screen.getByText('file: src/main.tsx')).toBeInTheDocument()
  })

  it('sets dir="auto" on the memory text so right-to-left text sets its own direction', () => {
    renderMeta({ content: 'نور الهدى عبد الرحمن يفضل التقارير المختصرة.' })

    expect(screen.getByText('نور الهدى عبد الرحمن يفضل التقارير المختصرة.')).toHaveAttribute('dir', 'auto')
  })
})
