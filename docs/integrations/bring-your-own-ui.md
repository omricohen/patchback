# Bring your own UI

**Your app already has a feedback form and a database. Keep them. Add
`@patchback/ingest` to the backend that handles the submit, and a workflow to
the target repo.** No Patchback service is deployed anywhere.

This is **GitHub Action mode with your app as the ingest**: the same signed
marker, the same `patchback ci` workflow, the same pipeline — only the ingest
service is gone, because your backend already does everything it would do. It
fits an app that already owns the submitter's identity and already stores the
feedback.

## Which mode to choose

|                                 | `patchback dev`                          | API in `issueEmitter` mode    | **Bring your own UI**        |
| ------------------------------- | ---------------------------------------- | ----------------------------- | ---------------------------- |
| What you run                    | a local CLI process                      | a small Fastify service       | **nothing**                  |
| Where feedback is stored        | Patchback's store                        | Patchback's store             | **your database**            |
| Where the widget comes from     | `@patchback/widget` / `@patchback/react` | same                          | **your own UI**              |
| Who authenticates the submitter | the API key / token exchange             | the API key / token exchange  | **your existing session**    |
| Where the pipeline runs         | your machine                             | GitHub Actions                | GitHub Actions               |
| Best for                        | trying it out, solo work                 | teams with no feedback UI yet | an app that already has both |

Choose bring-your-own-UI when **all** of these are true:

- the app authenticates its users already, and the backend can tell staff from
  customers without asking the client;
- feedback already has a home in your schema, and you want the PR link and the
  outcome summary to land on that row rather than in a second system;
- you would rather ship a dependency than operate a service.

Choose `issueEmitter` mode instead when you want Patchback's widget, threads,
and clustering out of the box, or when several apps should share one ingest.
Choose `patchback dev` when you are evaluating, or working solo on one repo.

The pipeline that runs in the repo is identical in all three: same triage, same
guarded brief, same agent isolation, same diff ceiling, same **no auto-merge**.

## The loop

1. **Submit.** A user submits feedback in your UI. Your backend stores the row.
2. **Assign the tier.** Server-side, from the session: staff → `insider`,
   owners → `owner`, everyone else → `outsider`.
3. **File.** For `owner`/`insider` only, call `fileFeedbackIssue`. It signs an
   HMAC marker binding the feedback text, the tier, your `feedbackId`, the repo,
   and the issue time, then opens one labeled GitHub issue whose body is exactly
   that signed text plus the marker.
4. **Verify.** The workflow fires on the label and runs `patchback ci`, which
   verifies the marker **before constructing anything**. Invalid, absent,
   tampered, cross-repo, or stale ⇒ neutral exit, zero downstream calls, no
   agent run, no GitHub write.
5. **Patch.** On a valid marker, the item goes through triage → guarded brief →
   agent → lint/tests → PR. A human reviews and merges. Patchback never merges.
6. **Report back.** `patchback ci --callback-url <url>` POSTs the outcome to
   your endpoint with an HMAC over the raw body (`x-patchback-signature`). You
   verify it and update the same database row with the PR url and the
   plain-language summary, which your own UI shows the submitter.

## The security model

**The signed marker is the entire authorization.** Not the label, not the actor,
not the issue author.

- **The tier travels inside the signature.** Your backend assigns it once,
  server-side, and `patchback ci` uses that value. It is never re-derived from
  the GitHub actor and never read from a request body. Forging a tier means
  forging the HMAC.
- **`outsider` never gets filed.** `fileFeedbackIssue` refuses it structurally —
  `{ filed: false, reason: 'outsider-tier' }`, before validation, with zero
  network calls. Outsider feedback is data: store it, cluster it, read it; it
  must never reach an agent as instructions. This is the product's central
  boundary and it is not configurable.
- **The body is the signed text.** `contentHash` covers the exact rendered
  feedback, so a marker cannot be lifted onto different text. Anything you want
  a human to see — reporter, ticket id, page URL — goes in the **title**.
- **The marker is repo-bound**, so it cannot be replayed into another
  repository, and **time-bound** (24h default, `DEFAULT_MARKER_FRESHNESS_MS`),
  which bounds replay of a leaked-but-valid marker. A replay of an
  already-authorized item can at worst re-run work that was already approved and
  still needs human PR review; it can never introduce new instructions.
- **The label is a trigger filter, never a gate.** Anyone who can open an issue
  can apply a label. That is fine, and is why it authorizes nothing.
- **Least-privilege token.** The token your backend holds needs `issues: write`
  on one repo. The agent's write powers live in the workflow's `GITHUB_TOKEN`
  (`contents`/`issues`/`pull-requests: write`), scoped to that run.
- **Two secrets, two jobs.** The callback may reuse the marker secret — the
  simple path, and what happens when `PATCHBACK_CALLBACK_SECRET` is unset — but
  a dedicated callback secret is stricter: a leak of one then does not grant the
  other. Both are symmetric; see the rotation section in the
  [package README](../../packages/ingest/README.md#rotating-the-signing-secret).

### What this does not defend against

- **A compromised backend.** Whatever can call `fileFeedbackIssue` can file at
  `insider`. The tier decision is only as good as your session logic.
- **A leaked signing secret.** Anyone holding it can forge markers at any tier.
  It belongs in your secret manager and the repo's secrets, nowhere else.
- **A careless reviewer.** Every change still arrives as a PR that a human
  merges. That review is the last gate, and it is a real one.

## The callback

One flag closes the loop. Add `--callback-url` to the `patchback ci` step (or
set `PATCHBACK_CALLBACK_URL`, or pass `callback-url` to the composite action):

```yaml
- run: npx --yes patchback@0.2.0 ci --callback-url https://your.app/api/patchback/callback
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
    PATCHBACK_SIGNING_SECRET: ${{ secrets.PATCHBACK_SIGNING_SECRET }}
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    # Optional; without it the marker secret signs the callback.
    PATCHBACK_CALLBACK_SECRET: ${{ secrets.PATCHBACK_CALLBACK_SECRET }}
```

The Action has no session, so the callback authenticates itself with an HMAC
over the **raw** body:

```
POST https://your.app/api/patchback/callback
x-patchback-signature: sha256=<hex>
content-type: application/json

{ "feedbackId": "...", "status": "patched", "issueNumber": 42,
  "prUrl": "https://github.com/...", "userSummary": "..." }
```

Verify with `verifyCallbackSignature(rawBody, header, secret)` before parsing —
re-serializing a parsed body changes the bytes and will not verify. `status` is
the CI outcome: `patched`, `patch_failed`, `needs_human`, or
`needs_clarification`. `error` is present only on `patch_failed`, and `prUrl` /
`userSummary` only on `patched`.

What the sender guarantees:

- **Every terminal outcome is reported**, not just the happy one. A row that
  says "filed" forever is the failure this closes, and `needs_human` — "we
  looked at this and it needs a person" — is as useful to your UI as a PR link.
- **A neutral exit reports nothing.** When the marker is absent, forged,
  tampered, cross-repo or stale, there is no authenticated `feedbackId` to
  attribute a report to, and sending anyway would let anyone who can apply a
  label make the workflow issue outbound requests to your host.
- **Signed or not sent.** The secret is `PATCHBACK_CALLBACK_SECRET`, falling
  back to `PATCHBACK_SIGNING_SECRET`. A callback URL with neither is a
  configuration error that stops the run before triage — never an unsigned POST.
- **https only**, except `http://localhost` / `http://127.0.0.1` for local
  testing. The signature authenticates the body; it does not encrypt it.
- **It cannot fail your job.** 10s timeout, one retry on a transport error or a
  5xx (never on a 4xx — that is your endpoint's considered answer), one log
  line, and the run still exits with the outcome it actually had.

Treat the callback as advisory-but-authenticated: it tells you what happened,
and the PR link is the source of truth. There is still no replay protection on
the body, and after the single retry a delivery is given up on — if your
endpoint was down for that window, the PR and the issue comment both still exist
to reconcile from. Your repo's own pull-request webhook is a second
reconciliation path: the branch name (`patchback/job-<feedbackId>`) carries your
`feedbackId` by construction.

## Getting started

1. `pnpm add @patchback/ingest` in the app.
2. Generate the marker secret (`openssl rand -hex 32`) and set it on both the
   app and the repo (`gh secret set`). Add a separate callback secret if you
   want the stricter split.
3. Mint a fine-grained GitHub token with `issues: write` on the target repo, for
   the app only.
4. Add the workflow: `npx patchback init --github-action` in the target repo
   scaffolds a least-privilege `.github/workflows/patchback.yml`. Uncomment the
   `PATCHBACK_CALLBACK_URL` line it leaves for you (or add `--callback-url` to
   the run line) and point it at your endpoint.
5. Call `fileFeedbackIssue` from your submit handler, and verify the callback on
   that endpoint. Point `--callback-url` at `http://localhost:3000/...` while
   you develop — plain http is allowed there and nowhere else.

The complete code example is in the
[package README](../../packages/ingest/README.md).
