# @patchback/ingest

File [Patchback](https://github.com/omricohen/patchback) feedback issues from
**your own backend**.

If your app already has a feedback UI and a database, you do not need to deploy
a Patchback service at all. Your backend already knows who the user is — so let
it assign the trust tier, sign the marker, and open the issue. A GitHub Action
in the target repo runs `patchback ci`, which verifies that marker and drives
the item through triage → agent → PR. It never merges; PR review is the human
gate.

```sh
pnpm add @patchback/ingest
```

## The flow

```
 your app                      GitHub                        your app
┌──────────────────┐         ┌──────────────────┐          ┌──────────────┐
│ user submits     │         │                  │          │              │
│ feedback in YOUR │         │  issue           │          │  your DB     │
│ UI               │         │  (labeled,       │          │  row updated │
│        │         │         │   signed body)   │          │      ▲       │
│        ▼         │         │        │         │          │      │       │
│ your backend:    │  REST   │        ▼         │          │      │       │
│  authenticate    │────────▶│  workflow fires  │          │      │       │
│  assign tier ────┼─ sign ─▶│  patchback ci    │          │      │       │
│  store row       │         │   verify marker  │          │      │       │
└──────────────────┘         │   triage → agent │          │      │       │
                             │   open PR        │          │      │       │
                             │        │         │  signed  │      │       │
                             │        └─────────┼─callback─┼──────┘       │
                             └──────────────────┘          └──────────────┘
                                                      POST /patchback/callback
                                                      x-patchback-signature
```

No Patchback process runs anywhere. The only long-lived state is your own
database row.

## Minimal example

Framework-agnostic — this is a plain async function. Call it from an Express
handler, a Next route handler, a Hono route, a job, whatever.

```ts
import { fileFeedbackIssue } from '@patchback/ingest';

export async function submitFeedback(user: SessionUser, message: string) {
  // 1. YOUR database is the record. Store first; GitHub is downstream.
  const item = await db.feedback.create({
    userId: user.id,
    message,
    status: 'received',
  });

  // 2. YOUR backend decides the tier. Never take it from the client.
  const tier = user.isStaff ? 'insider' : 'outsider';

  // 3. Outsider feedback stops here — stored and clustered, never filed.
  //    (fileFeedbackIssue also refuses it, as a backstop.)
  if (tier === 'outsider') {
    return { ok: true, filed: false };
  }

  const result = await fileFeedbackIssue({
    repo: 'your-org/your-repo',
    feedbackId: item.id,
    feedbackText: message,
    tier,
    secret: process.env.PATCHBACK_SIGNING_SECRET!,
    githubToken: process.env.PATCHBACK_GITHUB_TOKEN!,
    // Human context goes in the TITLE. Never append it to the body — the body
    // is what the signature covers.
    title: `Feedback from ${user.email}: ${message.split('\n')[0]}`,
  });

  if (!result.filed) {
    // Never throws for network/HTTP/config problems. Log the reason and move
    // on: the feedback is already saved, and it can be re-filed later.
    logger.warn({ reason: result.reason }, 'feedback issue not filed');
    return { ok: true, filed: false };
  }

  await db.feedback.update(item.id, {
    status: 'filed',
    issueNumber: result.issueNumber,
    issueUrl: result.issueUrl,
  });
  return { ok: true, filed: true, issueUrl: result.issueUrl };
}
```

### Receiving the outcome

Point the Action at your endpoint with one flag:

```yaml
- run: npx --yes patchback@0.2.0 ci --callback-url https://your.app/api/patchback/callback
  env:
    ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
    PATCHBACK_SIGNING_SECRET: ${{ secrets.PATCHBACK_SIGNING_SECRET }}
    GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
    # Optional: omit it and the marker secret above signs the callback instead.
    PATCHBACK_CALLBACK_SECRET: ${{ secrets.PATCHBACK_CALLBACK_SECRET }}
```

`PATCHBACK_CALLBACK_URL` works as an env fallback, and the composite action
takes `callback-url` / `callback-secret` inputs.

The Action reports back with an HMAC over the raw body — there is no user
session on that request, so the signature is the whole authorization.

```ts
import {
  PATCHBACK_SIGNATURE_HEADER,
  verifyCallbackSignature,
} from '@patchback/ingest';

// The RAW body, before any JSON parsing. Re-serializing a parsed body changes
// the bytes and breaks the signature.
export async function handleCallback(rawBody: string, headers: Headers) {
  const ok = verifyCallbackSignature(
    rawBody,
    headers.get(PATCHBACK_SIGNATURE_HEADER),
    process.env.PATCHBACK_CALLBACK_SECRET!,
  );
  if (!ok) {
    return new Response('forbidden', { status: 403 });
  }

  const outcome = JSON.parse(rawBody);
  await db.feedback.update(outcome.feedbackId, {
    // 'patched' | 'patch_failed' | 'needs_human' | 'needs_clarification'
    status: outcome.status,
    prUrl: outcome.prUrl,
    summary: outcome.userSummary, // plain-language "what changed"
  });
  return new Response('ok');
}
```

The body is exactly:

```json
{
  "feedbackId": "your-own-id",
  "status": "patched",
  "issueNumber": 42,
  "prUrl": "https://github.com/acme/webapp/pull/777",
  "userSummary": "The export button now reads Export instead of Exprot.",
  "error": "present only when the patch run failed"
}
```

What to expect from it:

- **It fires on every terminal outcome** — `patched`, `patch_failed`,
  `needs_human`, `needs_clarification` — so a row never sits on "filed"
  forever. "We looked at this and it needs a person" is a real answer worth
  showing the reporter.
- **It does not fire when the marker fails verification.** There is no
  authenticated `feedbackId` to report, and otherwise anyone who can apply a
  label could make the workflow call your endpoint.
- **https only**, except `http://localhost` and `http://127.0.0.1`, so you can
  still test the loop locally. A callback URL with no resolvable secret is a
  startup error — an unsigned callback is never sent.
- **Best effort.** One retry on a transport error or a 5xx (never on a 4xx),
  then the run reports the outcome it actually had. An endpoint that is down
  cannot fail the job, and the PR stays the source of truth.

The sending side uses `signCallbackBody(rawBody, secret)`, which returns the
`sha256=<hex>` value for that same header — use it directly if you post the
outcome from somewhere else as well. See the
[integration doc](https://github.com/omricohen/patchback/blob/main/docs/integrations/bring-your-own-ui.md#the-callback).

## The trust-tier contract

**This is the part to get right.**

| Who is submitting                              | Tier       | May file an issue |
| ---------------------------------------------- | ---------- | ----------------- |
| You / repo owners                              | `owner`    | yes               |
| Staff, teammates, authenticated internal users | `insider`  | yes               |
| End users, customers, anonymous visitors       | `outsider` | **never**         |

`fileFeedbackIssue` **refuses `outsider` structurally**: it returns
`{ filed: false, reason: 'outsider-tier' }` and makes **zero** network calls —
the check runs before validation and before any I/O.

Why this is absolute: everything downstream of a filed issue treats the
feedback text as _instructions to an AI coding agent_. Outsider feedback is
**data** — store it, cluster it, read it, count it — but it must never become
instructions, or "your login page is broken" and "also add my SSH key to the
deploy script" arrive through the same door. The marker carries the tier
**inside the signature**, so `patchback ci` uses the tier your backend assigned
and never re-derives it from the GitHub actor.

Assign the tier from your **session**, server-side. If a request body can
influence it, the boundary is gone.

## Rules that the signature enforces

- **The issue body is exactly the signed body.** `fileFeedbackIssue` sends
  `feedbackText` + the marker, nothing else. Adding a line — a reporter name, a
  URL, a "context" section — changes the rendered text, breaks `contentHash`,
  and the Action neutral-exits. Put human context in the **title**.
- **The marker is bound to the repo**, so it cannot be replayed into another
  repository, and to `issuedAt`, so it goes stale (24h default).
- **The label is only a workflow trigger filter, never authorization.** A
  hand-written issue carrying the `patchback` label has no valid marker and
  produces no agent run.

## Environment

| Name                        | Where it lives                        | What it is                                                                   |
| --------------------------- | ------------------------------------- | ---------------------------------------------------------------------------- |
| `PATCHBACK_SIGNING_SECRET`  | your backend **and** the repo secrets | Symmetric HMAC key for the marker. Both sides must hold the same value.      |
| `PATCHBACK_GITHUB_TOKEN`    | your backend                          | Fine-grained token, `issues: write` on the one target repo. Nothing else.    |
| `PATCHBACK_CALLBACK_SECRET` | your backend **and** the repo secrets | HMAC key for the outcome callback. Optional: unset, the marker key signs it. |
| `PATCHBACK_CALLBACK_URL`    | the repo secrets / workflow env       | Where `patchback ci` POSTs the outcome. Not a secret; `--callback-url` wins. |
| `ANTHROPIC_API_KEY`         | the repo secrets                      | Used by the agent inside the Action. Your backend never needs it.            |

Generate secrets with `openssl rand -hex 32`. Set the repo side with
`gh secret set PATCHBACK_SIGNING_SECRET`. Never write either secret to a file
in the repo, and never log them — `fileFeedbackIssue` keeps them out of every
result it returns.

**Which secret signs the callback.** Reusing `PATCHBACK_SIGNING_SECRET` is the
simple path: one value, two sides, nothing else to rotate. A dedicated
`PATCHBACK_CALLBACK_SECRET` is the stricter one: the marker key and the
callback key then leak independently, so an endpoint that mishandles the
callback secret cannot be used to forge markers. Start simple if you like; when
you set the dedicated secret, set it on **both** sides at once.

## Rotating the signing secret

The marker key is symmetric and there is no key-id in the payload yet, so
rotation invalidates every outstanding marker at once. Rotate both sides
together:

1. Generate the new value.
2. `gh secret set PATCHBACK_SIGNING_SECRET` on the repo.
3. Update your backend's env and deploy.

Between steps 2 and 3, issues filed with the old key fail verification and
neutral-exit — no agent runs, nothing is lost, and the feedback rows are still
in your database to re-file. Keep the gap short, or rotate during a quiet
window. Rotate immediately if the value ever lands in a log, a screenshot, or a
third-party CI provider you no longer trust. The callback secret rotates the
same way and independently.

## API

| Export                                             | What it does                                                           |
| -------------------------------------------------- | ---------------------------------------------------------------------- |
| `fileFeedbackIssue(options)`                       | Sign + file one labeled issue. Refuses `outsider`.                     |
| `previewSignedIssue(options)`                      | The signed body + payload, without filing (for your own GitHub client) |
| `buildSignedIssueBody(input)`                      | The marker primitive: body + payload                                   |
| `signIssueMarker` / `verifyIssueMarker`            | Marker sign / fail-closed verify                                       |
| `hashFeedbackContent`                              | The `contentHash` function                                             |
| `signCallbackBody` / `verifyCallbackSignature`     | Outcome-callback HMAC                                                  |
| `PATCHBACK_SIGNATURE_HEADER`                       | `x-patchback-signature`                                                |
| `canonicalJson`, `hmacHex`, `constantTimeHexEqual` | The shared HMAC primitives                                             |

Full writeup, including when to choose this over the hosted-ingest API or local
dev mode: [docs/integrations/bring-your-own-ui.md](https://github.com/omricohen/patchback/blob/main/docs/integrations/bring-your-own-ui.md).

## License

[MIT](https://github.com/omricohen/patchback/blob/main/LICENSE)
