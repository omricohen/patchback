# STATE — where we left off

_Last updated: 2026-07-27 (post-v0.2 bug fix — install dependencies before checks)_

## Current phase

**Post-v0.2 hardening from real-repo contact.** v0.2 (Phases 1–7) is feature
complete; this session fixed a blocker found while demoing against a real
Next.js repo, on branch `fix-install-deps-before-checks` (branched from
up-to-date `main`; NOT merged, NOT pushed — Omri's call).

## What's done (this session)

**The bug:** the pipeline cloned the target repo into a scratch dir and ran the
repo's OWN `lint`/`test` scripts, but nothing ever installed dependencies. With
no `node_modules`, real repos failed with `sh: next: command not found` /
`sh: vitest: command not found`, the one repair attempt failed identically, and
the job ended `patch.failed` with no PR — i.e. Patchback could not produce a PR
for essentially any real-world JS/TS repo. The fixtures hid it: their check
scripts are dependency-free `node -e` one-liners, and the main scratch fixture
has no `package.json` at all (so checks are skipped).

**The fix:**

- `packages/agent-core/src/install-deps.ts` (new) — `installDependencies()`
  plus the pure `planInstall()` command selector: `npm ci` / `npm install`,
  `pnpm install --frozen-lockfile` / `pnpm install`,
  `yarn install --immutable` (berry) or `--frozen-lockfile` (classic) /
  `yarn install`, `bun install`. Reproducible form when the manager's lockfile
  is present, plain install when it is not.
- Detection is REUSED, not duplicated: the repo-reader's lockfile-first logic is
  now the exported `detectPackageManager()`, called by both
  `readRepoConventions()` and the installer.
- Skips (no process spawned) when: no `package.json`, no detected checks, or
  `install.enabled === false`.
- `packages/api/src/pipeline.ts` — installs ONCE per job, lazily on the first
  check run, latched so the post-repair re-check reuses it.
- Install failure ≠ check failure: `DependencyInstallError` fails the job with
  `dependency install failed (npm ci) — the repo's checks could not run: …`
  plus the output tail; `explainPatchFailure` (CLI) matches it first and gives
  install-specific advice.
- Config: `install: { enabled, timeoutMs }` on `DefaultPipelineOptions` and
  `ApiConfig`, default ENABLED with a 5-minute timeout (reusing `runProcess`'s
  process-group-kill timeout). `install.timeoutMs <= 0` is a startup
  `ConfigError`.

**Tests (fast, hermetic, no network):** command-selection matrix per manager ×
lockfile; every skip condition; detection reuse and yarn-berry detection via a
fake package-manager shim on PATH
(`packages/agent-core/test/fixtures/fake-pm.mjs`); a real offline `npm ci` on a
dependency-free fixture; pipeline integration on a fixture repo whose `test`
script FAILS unless the install's `postinstall` marker exists (so
install-before-checks is proven by the check itself); install-once across a
repair; the `enabled: false` opt-out; an install failure surfacing as an install
failure with the scratch dir still cleaned up; and a pinning test that a repo
with no `package.json` attempts no install at all.

## Gate status

`pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm format:check` —
all green on `fix-install-deps-before-checks` (exit codes verified individually).

## Next concrete steps

- **Omri's call:** review + merge `fix-install-deps-before-checks`, and the
  outstanding `v2-*` phase branch stack, into `main`.
- Re-run the dev-mode rehearsal against a real repo now that dependencies get
  installed — this is the fix's real acceptance test.
- Related, still open: **baseline-aware checks** (a repo that is already red on
  its base branch still can never produce a PR — see `.claude/OPEN_ISSUES.md`),
  and install latency / no warm package store (new entry, same file).
- **Launch gate (needs Omri — real credentials / npm login / a second human):**
  the human-only list in `docs/extraction-checklist.md` "Remaining — requires
  Omri".

## Context to pick up cleanly

- **pnpm only.** Gate = `pnpm lint && pnpm typecheck && pnpm test && pnpm build`
  (+ `pnpm format:check` kept clean).
- **No auto-merge, ever. Triage before code. Trust tiers are a security
  boundary. Capture is opt-in/maskable. Local-first.** Not up for relaxation.
- Installing runs the target repo's (and its dependencies') lifecycle scripts
  unsandboxed — logged in `.claude/OPEN_ISSUES.md` as a widening of the existing
  check-runner sandboxing issue, not solved here.
- Phase plans live under `.a5c/runs/…/artifacts/` (do not touch `.a5c/`).
- Nothing is pushed; the `v2-*` branches remain unmerged working history.
