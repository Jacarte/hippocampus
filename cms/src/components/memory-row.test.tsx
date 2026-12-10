import { describe, it, expect, afterEach, vi } from 'vitest'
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

describe('MemoryRow visit status', () => {
  function renderVisitRow(freshness: AdminMemorySummary['freshness'], popularity?: AdminMemorySummary['popularity']) {
    render(
      <ul>
        <MemoryRow memory={memory({ freshness, popularity })} actions={null} />
      </ul>,
    )
  }

  it('shows a recent visit in the meta line with its relative age and the visually hidden prefix', () => {
    renderVisitRow(
      { ...memory().freshness!, last_visited_at: new Date(Date.now() - 3 * 86_400_000).toISOString(), never_visited: false },
      { total_visits: 3, visit_ratio: 0.2 },
    )

    const tag = screen.getByText('Visited 3d ago')
    expect(tag).toHaveClass('visit-tag', 'is-recent')
    expect(tag).toHaveTextContent('Visit status: Visited 3d ago')
    expect(tag.parentElement).toHaveClass('memory-row-meta')
  })

  it('gives a visit older than the recent window the muted class', () => {
    renderVisitRow({ ...memory().freshness!, last_visited_at: new Date(Date.now() - 30 * 86_400_000).toISOString(), never_visited: false })

    expect(screen.getByText('Visited 1mo ago')).toHaveClass('visit-tag', 'is-older')
    expect(screen.queryByText('Visited 1mo ago')).not.toHaveClass('is-recent')
  })

  it('shows Never visited, muted and dashed, when never_visited is true', () => {
    renderVisitRow(memory().freshness)

    const tag = screen.getByText('Never visited')
    expect(tag).toHaveClass('visit-tag', 'is-never')
    expect(tag).toHaveTextContent('Visit status: Never visited')
  })

  it('puts the exact last visit and the total count in the title', () => {
    renderVisitRow(
      { ...memory().freshness!, last_visited_at: new Date('2026-12-10T12:00:00Z').toISOString(), never_visited: false },
      { total_visits: 3, visit_ratio: 0.2 },
    )

    expect(screen.getByTitle(/^3 visits · last 10 Dec 2026 /)).toHaveTextContent(/Visited/)
  })

  it('renders no visit tag when the server sent no freshness', () => {
    renderVisitRow(undefined)

    expect(screen.queryByText(/Visit status:/)).not.toBeInTheDocument()
    expect(screen.queryByText(/Visited|Never visited/)).not.toBeInTheDocument()
  })
})

describe('MemoryRow pin controls', () => {
  function renderPinRow(metadata: AdminMemorySummary['metadata'], busy = false) {
    const onDecision = vi.fn()
    render(
      <ul>
        <MemoryRow memory={memory({ metadata })} pin={{ busy, onDecision }} actions={null} />
      </ul>,
    )
    return onDecision
  }

  it('offers Pin for an unpinned memory and approves on click', () => {
    const onDecision = renderPinRow({ type: 'decision' })
    fireEvent.click(screen.getByRole('button', { name: 'Pin' }))
    expect(onDecision).toHaveBeenCalledWith('approve')
  })

  it('offers Unpin with the pinned badge for an approved memory', () => {
    const onDecision = renderPinRow({ pinned: true })
    expect(screen.getByText('pinned')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Unpin' }))
    expect(onDecision).toHaveBeenCalledWith('unpin')
  })

  it('offers Approve pin and Reject pin with the pending badge for a pending memory', () => {
    const onDecision = renderPinRow({ pinned: 'pending' })
    expect(screen.getByText('pending')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Approve pin' }))
    fireEvent.click(screen.getByRole('button', { name: 'Reject pin' }))
    expect(onDecision).toHaveBeenNthCalledWith(1, 'approve')
    expect(onDecision).toHaveBeenNthCalledWith(2, 'reject')
  })

  it('disables the pin controls while a decision is running', () => {
    renderPinRow({ pinned: 'pending' }, true)
    expect(screen.getByRole('button', { name: 'Approve pin' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Reject pin' })).toBeDisabled()
  })

  it('renders no pin controls when no pin handler is given', () => {
    render(
      <ul>
        <MemoryRow memory={memory({ metadata: { type: 'decision' } })} actions={null} />
      </ul>,
    )
    expect(screen.queryByRole('button', { name: 'Pin' })).not.toBeInTheDocument()
  })
})
