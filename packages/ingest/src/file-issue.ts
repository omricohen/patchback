import {
  canInitiatePatchJob,
  isTrustTier,
  type TrustTier,
} from '@patchback/types';

import {
  buildSignedIssueBody,
  type IssueMarkerPayload,
} from './issue-marker.js';

/**
 * `fileFeedbackIssue` — the packaged "bring your own UI" ingest.
 *
 * An app that already has its own feedback UI and database does not need the
 * Patchback API deployed at all. Its backend authenticates the user, assigns
 * the trust tier SERVER-SIDE, and calls this function: it signs the marker and
 * opens one labeled GitHub issue with a single REST call. A workflow then runs
 * `patchback ci`, which verifies that marker before anything else happens.
 *
 * Design constraints, all load-bearing:
 *
 * - **Dependency-light.** Node builtins + `@patchback/types`. It is meant to
 *   sit inside somebody else's Express/Next/Hono backend; it must not drag in
 *   Fastify, a GitHub SDK, or the rest of Patchback.
 * - **The body is EXACTLY the signed body.** Human context (who reported it,
 *   an internal ticket id, a page URL) goes in the TITLE, never the body —
 *   appending a line to the body changes the rendered feedback text and
 *   invalidates `contentHash`, so the Action would neutral-exit.
 * - **Outsider tier is refused structurally**, before any network call. See
 *   the guard below.
 * - **Never throws for expected failures** (bad config, network, HTTP). The
 *   caller is a request handler; a feedback submission failing to reach GitHub
 *   must not 500 the user's page. Programmer errors in the marker layer still
 *   throw.
 * - **Never logs or echoes** the token or the signing secret, including in
 *   failure results.
 */

/** Minimal structural type for the global `fetch`, so tests can inject a spy. */
export type FetchLike = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
}>;

export type FileFeedbackIssueFailure =
  /**
   * The trust boundary. Outsider feedback is DATA, never instructions: it is
   * refused here, with zero network calls, so no outsider text can ever reach
   * an agent through this path.
   */
  | 'outsider-tier'
  /** `tier` was not one of the known trust tiers. */
  | 'invalid-tier'
  /** `repo` was not in `owner/name` form. */
  | 'invalid-repo'
  /** `feedbackText` was empty (or whitespace only). */
  | 'empty-feedback'
  /** `feedbackId` was empty. */
  | 'missing-feedback-id'
  /** No signing secret supplied — refuse rather than file an unsigned issue. */
  | 'missing-secret'
  /** No GitHub token supplied. */
  | 'missing-token'
  /** GitHub answered non-2xx (see `status`). */
  | 'http-error'
  /** The request did not complete (DNS, TLS, socket, offline). */
  | 'network-error'
  /** The request exceeded `timeoutMs`. */
  | 'timeout'
  /** GitHub answered 2xx with a body that was not a usable issue. */
  | 'malformed-response';

export type FileFeedbackIssueResult =
  | { filed: true; issueNumber: number; issueUrl: string }
  | { filed: false; reason: FileFeedbackIssueFailure; status?: number };

export interface FileFeedbackIssueOptions {
  /** Target repository as `owner/name`. Bound INSIDE the signature. */
  repo: string;
  /** Your own id for this feedback item. Nonce + deterministic branch key. */
  feedbackId: string;
  /** The user's feedback text, verbatim. Becomes the whole issue body. */
  feedbackText: string;
  /**
   * The trust tier YOUR backend assigned after authenticating the user. Never
   * take this from the client. `outsider` is refused (see the guard).
   */
  tier: TrustTier;
  /** Shared HMAC secret; must equal the repo's `PATCHBACK_SIGNING_SECRET`. */
  secret: string;
  /** Fine-grained GitHub token with issues:write on `repo`. Never logged. */
  githubToken: string;
  /** Workflow trigger label. Default `patchback`. NEVER authorization. */
  label?: string;
  /** Issue title. Derived from the first line of the feedback if absent. */
  title?: string;
  /** Injectable fetch, for tests. Defaults to the global `fetch`. */
  fetch?: FetchLike;
  /** Request timeout in ms. Default 10_000. */
  timeoutMs?: number;
  /** Clock injection, for deterministic tests. */
  now?: () => Date;
}

const DEFAULT_LABEL = 'patchback';
const DEFAULT_TIMEOUT_MS = 10_000;
const TITLE_MAX = 80;
const GITHUB_API = 'https://api.github.com';
const REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

/** Sign the marker and open one labeled GitHub issue. */
export async function fileFeedbackIssue(
  options: FileFeedbackIssueOptions,
): Promise<FileFeedbackIssueResult> {
  // ---------------------------------------------------------------------
  // THE TRUST BOUNDARY. First check, before validation, before any I/O.
  // `outsider` feedback is data only — it must never be handed to an agent as
  // instructions. Refusing structurally here (rather than at some later gate)
  // means a caller cannot reach the network with outsider text even by
  // misconfiguring everything else. Store it in your own database and cluster
  // it; do not file it.
  // ---------------------------------------------------------------------
  if (!isTrustTier(options.tier)) {
    return { filed: false, reason: 'invalid-tier' };
  }
  if (!canInitiatePatchJob(options.tier)) {
    return { filed: false, reason: 'outsider-tier' };
  }

  const feedbackText =
    typeof options.feedbackText === 'string'
      ? options.feedbackText.replace(/\r\n/g, '\n').trim()
      : '';
  if (feedbackText === '') {
    return { filed: false, reason: 'empty-feedback' };
  }
  if (typeof options.repo !== 'string' || !REPO_RE.test(options.repo)) {
    return { filed: false, reason: 'invalid-repo' };
  }
  if (typeof options.feedbackId !== 'string' || options.feedbackId === '') {
    return { filed: false, reason: 'missing-feedback-id' };
  }
  if (typeof options.secret !== 'string' || options.secret === '') {
    return { filed: false, reason: 'missing-secret' };
  }
  if (typeof options.githubToken !== 'string' || options.githubToken === '') {
    return { filed: false, reason: 'missing-token' };
  }

  const { body } = buildSignedIssueBody({
    feedbackText,
    tier: options.tier,
    repo: options.repo,
    feedbackId: options.feedbackId,
    issuedAt: (options.now?.() ?? new Date()).toISOString(),
    secret: options.secret,
  });

  const doFetch = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
  if (typeof doFetch !== 'function') {
    return { filed: false, reason: 'network-error' };
  }

  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);

  try {
    const response = await doFetch(
      `${GITHUB_API}/repos/${options.repo}/issues`,
      {
        method: 'POST',
        headers: {
          accept: 'application/vnd.github+json',
          authorization: `Bearer ${options.githubToken}`,
          'content-type': 'application/json',
          'user-agent': 'patchback-ingest',
          'x-github-api-version': '2022-11-28',
        },
        body: JSON.stringify({
          title: issueTitle(options.title, feedbackText),
          body,
          labels: [options.label ?? DEFAULT_LABEL],
        }),
        signal: controller.signal,
      },
    );

    if (!response.ok) {
      // Deliberately no response body in the result: GitHub echoes request
      // context on some errors, and this value tends to end up in app logs.
      return { filed: false, reason: 'http-error', status: response.status };
    }

    const parsed = (await response.json()) as unknown;
    const issue = asIssue(parsed);
    if (issue === undefined) {
      return {
        filed: false,
        reason: 'malformed-response',
        status: response.status,
      };
    }
    return { filed: true, issueNumber: issue.number, issueUrl: issue.url };
  } catch {
    // Includes abort, DNS/TLS/socket failures, and a JSON body that will not
    // parse. The secret and the token are never part of the surfaced result.
    return { filed: false, reason: timedOut ? 'timeout' : 'network-error' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The signed payload for a given input, without filing anything — for callers
 * that want to persist the marker fields (or file the issue through their own
 * GitHub client). `buildSignedIssueBody` is the underlying primitive.
 */
export function previewSignedIssue(
  options: Pick<
    FileFeedbackIssueOptions,
    'repo' | 'feedbackId' | 'feedbackText' | 'tier' | 'secret' | 'now'
  >,
): { body: string; payload: IssueMarkerPayload } {
  return buildSignedIssueBody({
    feedbackText: options.feedbackText,
    tier: options.tier,
    repo: options.repo,
    feedbackId: options.feedbackId,
    issuedAt: (options.now?.() ?? new Date()).toISOString(),
    secret: options.secret,
  });
}

/** First line of the feedback, clipped to ~80 chars on a word boundary. */
export function issueTitle(
  explicit: string | undefined,
  feedbackText: string,
): string {
  if (explicit !== undefined && explicit.trim() !== '') {
    return clip(explicit.trim());
  }
  const firstLine = feedbackText.split('\n', 1)[0]?.trim() ?? '';
  return clip(firstLine === '' ? 'Feedback' : firstLine);
}

function clip(text: string): string {
  if (text.length <= TITLE_MAX) {
    return text;
  }
  const head = text.slice(0, TITLE_MAX - 1);
  const lastSpace = head.lastIndexOf(' ');
  return `${(lastSpace > 40 ? head.slice(0, lastSpace) : head).trimEnd()}…`;
}

function asIssue(value: unknown): { number: number; url: string } | undefined {
  if (value === null || typeof value !== 'object') {
    return undefined;
  }
  const v = value as Record<string, unknown>;
  if (typeof v.number !== 'number' || typeof v.html_url !== 'string') {
    return undefined;
  }
  return { number: v.number, url: v.html_url };
}
