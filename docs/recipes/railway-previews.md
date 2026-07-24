# Recipe: "Preview this change" links for repos deployed on Railway

**This is provider glue, not a Patchback feature.** Patchback does not create
preview environments and this recipe does not change that. It is a workflow you
add to _your_ repo so that your existing Railway previews become visible to
Patchback the same way Vercel's, Netlify's, and Cloudflare Pages' already are.
Nothing here is required to use Patchback — skip it and every other feature
works; the widget just never shows a preview link.

## Why it is needed

Patchback's outcome view offers a **"Preview this change"** link. It gets that
link by reading `environment_url` from the newest **successful,
non-production** GitHub Deployment status on the patch PR's head commit
(`getPreviewDeploymentUrl` in `packages/github`). Vercel, Netlify and
Cloudflare Pages publish a per-PR URL in that field, so the link appears with
no extra work.

Railway does not. Railway's PR Environments feature replicates your services
into an isolated ephemeral environment per pull request, and **one** GitHub
deployment covers that whole environment — which may contain several services
with several different URLs. There is no single service URL to put in
`environment_url`, so Railway's deployment status points at the Railway
project page instead, and the per-service URLs are delivered as a
[PR comment from the Railway GitHub bot](https://docs.railway.com/guides/preview-deployments-with-pr-environments).
Users have reported the resulting deployment link as unhelpful:
[PR deployment preview URL is wrong link](https://station.railway.com/questions/pr-deployment-preview-url-is-wrong-link-38742cd9).

A PR comment is not something Patchback can consume — it is untrusted text on a
PR, not a structured deployment record. So the fix is to publish the structured
record yourself: resolve the PR environment's public domain from
[Railway's public GraphQL API](https://docs.railway.com/integrations/api) and
write it to the GitHub Deployments API. That is all the workflow below does.

## What to add

1. Copy [`railway-preview-deployment.yml`](railway-preview-deployment.yml) into
   your repo as `.github/workflows/railway-preview.yml`.
2. Replace the placeholder values (see the next section). Every placeholder is
   read from a repo **secret** or **variable** — nothing is hardcoded in the
   file.

What it does, in order: on `pull_request` (`opened`, `synchronize`,
`reopened`) it looks up the ephemeral Railway environment whose recorded PR
number matches this PR (falling back to a head-branch-name match), reads that
environment's domain for **one** service you nominate, and then creates a
GitHub Deployment plus a `success` Deployment Status with
`environment_url: https://<that domain>`. Patchback picks it up on its next
poll.

Design points worth knowing before you trust it:

- **Least privilege.** The workflow grants exactly `deployments: write` at the
  workflow level, which drops every other scope to `none`. It never checks out
  your code.
- **Fail safe, never wrong.** If the environment or the domain is not resolvable
  yet, the job retries for about 2.5 minutes and then exits **successfully
  without writing a status**. No placeholder URL, no guessed hostname, no red X
  on the PR. A missing preview link is a non-event; a wrong one sends a
  reviewer to the wrong app.
- **No auto-merge.** GitHub's create-deployment endpoint defaults `auto_merge`
  to `true`, which would merge your base branch into the PR branch as a side
  effect. The template pins it to `false`. Do not remove that.
- **Forks are skipped.** Fork PRs get no secrets, so the job exits immediately.
  Patchback's own patch PRs come from branches in your own repo, so this does
  not affect the Patchback loop.
- **The token is never echoed.** It is passed as an env var, marked with
  `core.setSecret`, and API failures log a status code, never a request.

## Secrets and variables to set

In **Settings → Secrets and variables → Actions**:

| Kind     | Name                   | Value                                                                                                          |
| -------- | ---------------------- | -------------------------------------------------------------------------------------------------------------- |
| Secret   | `RAILWAY_TOKEN`        | A Railway **account or workspace** token (Railway dashboard → Account Settings → Tokens)                       |
| Variable | `RAILWAY_PROJECT_ID`   | `<your-railway-project-id>` — a UUID, from the project's Settings or the `RAILWAY_PROJECT_ID` service variable |
| Variable | `RAILWAY_SERVICE_ID`   | `<your-railway-service-id>` — the UUID of the ONE service a reviewer should open                               |
| Variable | `RAILWAY_SERVICE_NAME` | Alternative to `RAILWAY_SERVICE_ID`: the service's display name, e.g. `web`                                    |

Set exactly one of `RAILWAY_SERVICE_ID` / `RAILWAY_SERVICE_NAME`; the ID is
more robust (renaming the service does not break it). The IDs are also visible
in the Railway dashboard under a service's "Railway provided variables".

Token choice matters: Railway **project** tokens authenticate with a
`Project-Access-Token` header rather than `Authorization: Bearer`, and are
scoped to a single environment, so they cannot enumerate the ephemeral PR
environments this recipe needs. Use an account or workspace token, scoped as
narrowly as your plan allows, and rotate it like any other CI credential.

**Multiple services.** By design this publishes **one** URL — the deployment
API has one `environment_url` and the widget shows one link. Pick the
user-facing service. If you genuinely need several, keep Railway's own PR
comment for the rest.

## The Patchback-side prerequisite

Surfacing the link needs the Patchback GitHub token's **optional
`Deployments: read`** repository permission (and, in Action mode,
`deployments: read` in the workflow's `permissions` block — the scaffolded
`patchback init --github-action` workflow already has it). Without it,
`getPreviewDeploymentUrl` cannot see the deployment this recipe creates, and
previews are silently absent. See
[`packages/github/README.md`](../../packages/github/README.md).

Note the two tokens are unrelated: this recipe's `deployments: write` belongs to
the workflow's own `GITHUB_TOKEN`, while Patchback reads with your fine-grained
PAT.

## How to verify it worked

1. Open (or reopen) a PR on the repo and let the workflow run. Its log ends
   either with `Published preview deployment: https://…` or with a notice
   beginning `Railway preview URL not published:` and the reason.
2. On the PR page, the **Deployments** section (and the environment badge in the
   timeline) should show a `preview` environment whose "View deployment" button
   goes to your Railway service URL, not to the Railway project page.
3. Or check the API directly:

   ```bash
   gh api "repos/your-org/your-repo/deployments?sha=$(gh pr view <pr> --json headRefOid -q .headRefOid)"
   gh api repos/your-org/your-repo/deployments/<id>/statuses --jq '.[0] | {state, environment_url}'
   ```

   You want `state: "success"` and an `environment_url` on your Railway domain.

4. In the widget thread for the feedback item that produced the PR, the
   **"Preview this change"** link should appear within one poll interval.

If step 2 works but step 4 does not, the missing piece is almost always the
`Deployments: read` permission on the Patchback token.

## Honest limits

- **Untested against a live Railway account.** The queries were written against
  Railway's live schema, verified by introspecting
  `https://backboard.railway.com/graphql/v2` — the `environments` query takes
  `projectId` and `isEphemeral`, `Environment.meta` carries `prNumber` and
  `branch`, and `domains(projectId, environmentId, serviceId)` returns
  `serviceDomains` and `customDomains`, each with a `domain` field. What is
  **not** verified is the end-to-end run: a real token, a real PR environment,
  real timing. Confirm that the first time. If something is off, the failure
  mode is a notice in the log and no link — not a wrong link. (The script's
  control flow was exercised against a stubbed Railway API and a stubbed
  Octokit while writing this — happy path, no domain, no environment, HTTP
  error, malformed domain, missing config — and every non-happy path ends with
  a notice and no deployment status. That is a logic check, not a Railway
  check.)
- **Timing.** 10 attempts × 15s covers a couple of minutes. A cold Railway
  environment that takes longer to get a domain will simply produce no link on
  that run; raise `MAX_ATTEMPTS` (mind Railway's hourly API rate limit) or push
  again to re-trigger.
- **Two deployments per PR.** Railway's own deployment record still exists
  alongside the one this workflow writes. Patchback takes the **newest**
  non-production deployment with a successful status and a usable URL, and this
  workflow's deployment is created only after the domain resolves — i.e. after
  Railway's — so it should win. If you ever see the Railway project page link
  instead, re-run the workflow to publish a newer deployment, and treat the
  ordering as the thing to check.
- **Preview links are not access-gated by Patchback.** As with any provider,
  Patchback relays the URL; if your previews must stay private, protect them at
  the Railway end.
- **Railway may fix this upstream.** If Railway starts publishing per-service
  `environment_url`s, delete this workflow — Patchback will pick the URL up with
  no changes.
