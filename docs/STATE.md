# STATE — where we left off

_Last updated: 2026-07-27 (post-v0.2 — `patchback ci --callback-url` closes the bring-your-own-UI loop)_

## Current phase

**Post-v0.2 packaging from real-repo contact.** v0.2 (Phases 1–7) is feature
complete. This session works on branch `ci-callback-url` (branched from
up-to-date `main`; NOT merged, NOT pushed — Omri's call). The previous
session's `pkg-ingest` work (the 12th package, `@patchback/ingest`) is already
on `main`.

## What's done (this session)

**`patchback ci --callback-url <url>` — the outcome callback now has a sender.**

**Why:** `@patchback/ingest` shipped `verifyCallbackSignature` for the return
leg, but nothing ever POSTed to it — `patchback ci` only commented on the
issue, so an integrator wired up an endpoint and their feedback row sat on
"filed" forever, never learning the PR url or the plain-language summary. The
documented workaround ("add your own workflow step") could not work: `ci`
emitted no machine-readable output for such a step to consume.

- **The flag:** `--callback-url` (env fallback `PATCHBACK_CALLBACK_URL`; the
  composite action exposes `callback-url` / `callback-secret` inputs). Absent ⇒
  behaviour is exactly what it was, pinned by an absent-flag test that asserts
  zero outbound calls and identical comments/result.
- **Payload:** `feedbackId`, `status`, `issueNumber`, and the optional `prUrl`,
  `userSummary`, `error` — `status` being the existing `CiOutcome` union. Signed with
  `signCallbackBody` over the EXACT sent bytes, in `PATCHBACK_SIGNATURE_HEADER`
  (imported, not hardcoded). `CiResult` gained `userSummary` to carry it.
- **Fires on every terminal outcome** (`patched`, `patch_failed`,
  `needs_human`, `needs_clarification`); **never on the neutral exit**, since a
  rejected marker has no authenticated `feedbackId` and sending would let a
  prober with label rights trigger outbound requests.
- **Secret:** `PATCHBACK_CALLBACK_SECRET`, else `PATCHBACK_SIGNING_SECRET`
  (announced in the log, never printed). A URL with neither is a `CliError`
  before triage — an unsigned callback is never sent.
- **URL rule:** `isSafeHttpUrl` plus https-or-loopback on top (it permits any
  http host on its own). **Best effort:** 10s timeout, one retry on transport
  error/5xx and none on 4xx, one log line, exit code untouched. Logs carry the
  target origin only.
- Workflow template + action ship it **opt-in** (commented env lines, empty
  input defaults). Docs rewritten in `packages/ingest/README.md` and
  `docs/integrations/bring-your-own-ui.md`; the workaround wording is deleted.
- 45 new tests (28 unit, 16 through `runCi`, 1 pinning the template's opt-in),
  all over a fake fetch — no network anywhere in the suite.

## What's on `main` from the previous session

**Why:** Action mode was documented as "run the Patchback API in `issueEmitter`
mode", but an app that already has its own feedback UI and database does not
need any Patchback service — its backend can authenticate, assign the tier
server-side, sign the marker, and file the labeled issue itself. A production
app with its own feedback UI did exactly that and had to **vendor ~100 lines of
the marker-signing code**, because there was nothing to install. That session
removed the smell; this one gave the loop its return leg.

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
CLI tarball now carries `dist/callback.*` and no test files. Zero client
identifiers (the motivating integration is described only as "a production app
with its own feedback UI").

## Next concrete steps

- **Omri's call:** review + merge `ci-callback-url`, and the still-outstanding
  `v2-*` phase branch stack, into `main`.
- The callback's remaining gaps are logged in `.claude/OPEN_ISSUES.md`: no
  replay/freshness bound inside the signed body, and delivery gives up after
  the single retry (deliberate — a durable outbox would mean state the OSS
  version does not have).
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
