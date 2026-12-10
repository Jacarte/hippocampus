# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

One operator (the repo owner), on a desktop browser. Situation: the pi agent writes memories to a self-hosted Mem0 store; the operator opens the CMS to clean that store. Main job: search and curate memories (find stale, untyped, duplicate or noisy ones; fix, delete, copy, pin). Approving agent-requested pins is occasional. Monitoring is done in Grafana, not here.

## Product Purpose

The hippocampus CMS (`cms/`, served on :8080) is the admin UI for the Mem0 memory store. It answers "what should I clean, fix or pin?" It is the only place that can edit, delete, copy, pin and approve memories, and it knows the scope, `type`, freshness (decay) and pin state of each one.

## Positioning

Grafana and Postgres show the corpus read-only. The CMS is the one tool that changes it, so its design is organised around curation work (queues of things to fix), not around inspecting retrieval scores.

## Operating Context

- Calls `/admin/*` only; nginx proxies it to the server on :8000.
- Corpus size is about 6,000 memories across about 40 projects plus a `<userId>:global` scope; about 96% were untyped when last measured (2026-11-20).
- Pin approval (`POST /admin/memories/{id}/pin`) needs the `X-Admin-Token` header, kept in `sessionStorage`.

## Capabilities and Constraints

- Routes today: `/` overview, `/memories`, `/memories/:memoryId`, `/pins` (Pending pins). URLs may change in a redesign.
- Locked behaviour: real memory text is never hidden or auto-summarised; the decay formula in `cms/src/lib/decay.ts` must equal `retrieval_service.py`; the metadata editor never sends `pinned`; the admin token never goes to `localStorage` or URLs.
- Stack: React 19, Vite, react-router, hand-written CSS (`cms/src/index.css`), vitest. No UI library.
- Terminology: memory, scope (project or global), type (decision, stable-fact, procedure, problem-fix, untyped), pinned (true or pending), decay.

## Evidence on Hand

Live data in the local Mem0 stack. No brand assets, logo or style guide exist; do not invent any.

## Product Principles

1. Curation first: surface what needs a decision (untyped, stale, pending) before everything else.
2. Show the real text and real state; never summarise away what the agent would read.
3. Destructive and approval actions are deliberate and reversible where the API allows.
4. Dense and scannable beats decorative; this is a tool used repeatedly by one expert.
