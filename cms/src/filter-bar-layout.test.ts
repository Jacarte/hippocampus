/// <reference types="node" />
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

// The CMS package root is the working directory of `bun run test`; jsdom gives import.meta.url a non-file scheme.
const indexCss = readFileSync('src/index.css', 'utf8')

/** The declarations of every rule whose selector list (comma-separated) names exactly `selector`, in file order. */
function declarationsOf(selector: string): string {
  const css = indexCss.replace(/\/\*[\s\S]*?\*\//g, '')
  const found = [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
    .filter((rule) => rule[1].split(',').map((part: string) => part.trim()).includes(selector))
    .map((rule) => rule[2])
  if (found.length === 0) throw new Error(`no rule for ${selector}`)
  return found.join('\n')
}

/** The text of the media block that starts at `query`, up to the next top-level media block. */
function mediaBlock(query: string): string {
  const start = indexCss.indexOf(query)
  if (start === -1) throw new Error(`no ${query} block`)
  const next = indexCss.indexOf('@media', start + query.length)
  return indexCss.slice(start, next === -1 ? undefined : next)
}

/**
 * The Library filters and the Worklist filter bar share one 6-column grid: a label over a control, one label height
 * and one control height, so every label sits on one top edge per row and every control on another.
 */
describe('filter bar grid', () => {
  it('lays the fields out on one six-column grid, aligned at the top', () => {
    const bar = declarationsOf('.filter-bar')
    expect(bar).toMatch(/display:\s*grid;/)
    expect(bar).toMatch(/grid-template-columns:\s*repeat\(6, minmax\(0, 1fr\)\);/)
    expect(bar).toMatch(/align-items:\s*start;/)
  })

  it('defines the label and control heights once, as tokens', () => {
    expect(indexCss).toMatch(/--label-height:\s*1\.25rem;/)
    expect(declarationsOf('.filter-bar .field-label')).toMatch(/height:\s*var\(--label-height\);/)
  })

  it('keeps every field label on one line', () => {
    expect(declarationsOf('.filter-bar .field-label')).toMatch(/white-space:\s*nowrap;/)
  })

  it('gives every filter input, select and Apply dates button the same control height', () => {
    expect(declarationsOf('.filter-bar .control-input')).toMatch(/height:\s*var\(--control-height\);/)
    expect(declarationsOf('.filter-bar .control-select')).toMatch(/height:\s*var\(--control-height\);/)
    expect(declarationsOf('.created-row .button-ghost')).toMatch(/height:\s*var\(--control-height\);/)
  })

  it('spans the Search field across three columns and the Project field across two', () => {
    expect(declarationsOf('.filter-field--search')).toMatch(/grid-column:\s*span 3;/)
    expect(declarationsOf('.filter-field--project')).toMatch(/grid-column:\s*span 2;/)
  })

  it('puts the From, To and Apply dates controls on three columns, Apply on the control row', () => {
    expect(declarationsOf('.created-row')).toMatch(/grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\);/)
    expect(declarationsOf('.created-row .button-ghost')).toMatch(/align-self:\s*end;/)
  })

  it('keeps the Clear filters button on the control row, below the label', () => {
    expect(declarationsOf('.filter-clear')).toMatch(/margin-top:\s*calc\(var\(--label-height\) \+ var\(--space-1\)\);/)
  })

  it('puts the More filters disclosure on its own full-width row', () => {
    expect(declarationsOf('.filter-more')).toMatch(/grid-column:\s*1 \/ -1;/)
    expect(declarationsOf('.filter-more-fields')).toMatch(/grid-template-columns:\s*repeat\(6, minmax\(0, 1fr\)\);/)
  })

  it('drops to two columns at 980px, with Search and Visited spanning the row', () => {
    const tablet = mediaBlock('@media (max-width: 980px)')
    expect(tablet).toMatch(/\.filter-bar\s*\{\s*grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\);/)
    expect(tablet).toMatch(/\.filter-field--search,\s*\.filter-field--visited,\s*\.filter-field--project,\s*\.created-filter\s*\{\s*grid-column:\s*span 2;/)
  })

  it('stacks the filter bar and the Created row into one column at 720px', () => {
    const narrow = mediaBlock('@media (max-width: 720px)')
    expect(narrow).toMatch(/\.filter-bar\s*\{\s*grid-template-columns:\s*minmax\(0, 1fr\);/)
    expect(narrow).toMatch(/\.filter-bar > \*\s*\{\s*grid-column:\s*1 \/ -1;/)
    expect(narrow).toMatch(/\.created-row\s*\{\s*grid-template-columns:\s*minmax\(0, 1fr\);/)
  })
})
