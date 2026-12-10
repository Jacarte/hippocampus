import "@testing-library/jest-dom/vitest";

// jsdom has no layout; components that scroll an element into view need the method to exist.
if (typeof Element.prototype.scrollIntoView !== 'function') {
  Element.prototype.scrollIntoView = () => {}
}
