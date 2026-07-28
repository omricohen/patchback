# STATE — where we left off

_Last updated: 2026-07-27 (post-v0.2 — new package `@patchback/ingest`)_

## Current phase

**Post-v0.2 packaging from real-repo contact.** v0.2 (Phases 1–7) is feature
complete. This session added a 12th public package on branch `pkg-ingest`
(branched from up-to-date `main`; NOT merged, NOT pushed — Omri's call). The
previous session's `fix-install-deps-before-checks` work is already on `main`.

## What's done (this session)

**Why:** Action mode was documented as "run the Patchback API in `issueEmitter`
mode", but an app that already has its own feedback UI and database does not
need any Patchback service — its backend can authenticate, assign the tier
server-side, sign the marker, and file the labeled issue itself. A production
app with its own feedback UI did exactly that and had to **vendor ~100 lines of
the marker-signing code**, because there was nothing to install. This session
removes that smell.

**`@patchback/ingest` (new, 0.2.0, public, MIT):**

- **The marker MOVED** (not copied) out of `packages/api/src/issue-marker.ts`,
  together with the shared HMAC primitives from `packages/api/src/hmac.ts`.
  Those two api files are now pure re-export shims, so `@patchback/api`'s public
  surface, the routes, `patchback ci`, and every existing test are unchanged.
  Exactly ONE implementation in the tree (grep-verified).
- **A reference vector** generated from the pre-move implementation pins the
  wire format byte for byte (body + payload + signature + `contentHash`), so a
  future refactor cannot silently break a deployed backend/workflow pair.
- **`fileFeedbackIssue(options)`** — signs the marker and opens one labeled
  issue over a single REST POST. Dependency-light (node builtins +
  `@patchback/types`), injectable `fetch`/clock, 10s default timeout.
- **The outsider refusal is structural:** it returns the `outsider-tier` failure
  with **zero** network calls, checked before validation and before any I/O,
  spy-asserted. Expected failures (config/network/HTTP/timeout/
  malformed 2xx) all return `{ filed: false, reason }` — never throw, never echo
  the token or the secret.
- **Callback helpers** — `signCallbackBody` / `verifyCallbackSignature` over the
  raw body, constant-time, plus `PATCHBACK_SIGNATURE_HEADER`.
- 45 in-package tests; package README; `docs/integrations/bring-your-own-ui.md`
  (mode comparison, security model incl. what it does NOT defend against, the
  callback loop, rotation), linked from README and ROADMAP.

## Gate status

All five run individually from the repo root, true exit codes verified:
`pnpm lint` / `typecheck` / `test` / `build` / `format:check` — **0**.
`pnpm -r publish --dry-run --no-git-checks` — green for **all 12** packages; the
ingest tarball is LICENSE + README.md + dist + package.json (18 files, no src,
no tests). `gitleaks detect` — clean. Zero client identifiers.

## Next concrete steps

- **Omri's call:** review + merge `pkg-ingest`, and the still-outstanding `v2-*`
  phase branch stack, into `main`.
- Follow-up the docs already promise honestly: `patchback ci` does not POST the
  outcome callback yet (it comments on the issue), so integrators add a workflow
  step. A `--callback-url` flag on `ci` + a step in `workflow-template.ts` would
  close the loop — logged in `.claude/OPEN_ISSUES.md`.
- Still open from before: **baseline-aware checks** (a repo already red on its
  base branch can never produce a PR), install latency, and the launch gate
  (human-only list in `docs/extraction-checklist.md`).

## Context to pick up cleanly

- **pnpm only.** Gate = `pnpm lint && pnpm typecheck && pnpm test && pnpm build`
  (+ `pnpm format:check` kept clean).
- **No auto-merge, ever. Triage before code. Trust tiers are a security
  boundary. Capture is opt-in/maskable. Local-first.** Not up for relaxation.
- The marker wire format is now a published cross-version contract. Changing it
  breaks every deployed backend/workflow pair — the reference vector in
  `packages/ingest/src/issue-marker.test.ts` is there to make that loud.
- The app that motivated this package is a private client project; it is
  referred to in all repo docs only as "a production app with its own feedback
  UI". Keep it that way.
- Phase plans live under `.a5c/runs/…/artifacts/` (do not touch `.a5c/`).
- Nothing is pushed; the `v2-*` branches remain unmerged working history.
