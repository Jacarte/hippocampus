/**
 * Whether clamped text is cut off, from the element's measured sizes. A clamped element with hidden
 * lines has `scrollHeight` above `clientHeight`; an element that fits has them equal.
 */
export function isTextOverflowing(measured: { scrollHeight: number; clientHeight: number }): boolean {
  return measured.scrollHeight > measured.clientHeight
}

/**
 * Whether the show more / show less toggle is offered. Collapsed text needs the toggle only when it
 * overflows; expanded text always keeps the toggle so the row can be collapsed again.
 */
export function showToggle(overflowing: boolean, expanded: boolean): boolean {
  return overflowing || expanded
}
