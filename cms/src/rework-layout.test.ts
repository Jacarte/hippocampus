/// <reference types="node" />
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

// The CMS package root is the working directory of `bun run test`; jsdom gives import.meta.url a non-file scheme.
const indexCss = readFileSync('src/index.css', 'utf8')

/** The declarations of the first rule whose selector list (comma-separated) names exactly `selector`. */
function declarationsOf(selector: string): string {
  const css = indexCss.replace(/\/\*[\s\S]*?\*\//g, '')
  for (const rule of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    const selectors = rule[1].split(',').map((part: string) => part.trim())
    if (selectors.includes(selector)) return rule[2]
  }
  throw new Error(`no rule for ${selector}`)
}

/**
 * Single-column grids hold long proposal reasons on one nowrap line. An implicit `auto` column sizes to that line's
 * full width and pushes the page past the viewport, so each column is pinned to the container width.
 */
describe('rework run page grid columns', () => {
  it.each(['.page-stack', '.rework-run-header', '.rework-bulk', '.proposal-progress', '.rework-list', '.rework-detail', '.rework-pick-list', '.pin-project', '.pin-project-lists'])(
    '%s pins its single column to the container width',
    (selector) => {
      expect(declarationsOf(selector)).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\);/)
    },
  )

  it('keeps the long reason line inside its row', () => {
    expect(declarationsOf('.rework-reason-line')).toMatch(/min-width:\s*0;/)
    expect(declarationsOf('.rework-reason-line')).toMatch(/white-space:\s*nowrap;/)
  })
})
