import {
  PATCHBACK_SIGNATURE_HEADER,
  signCallbackBody,
} from '@patchback/ingest';
import { isSafeHttpUrl } from '@patchback/types';

import type { CiOutcome } from './ci.js';
import { CliError } from './errors.js';

/**
 * The outcome callback — the return leg for bring-your-own-UI integrations.
 *
 * An app that files feedback through `@patchback/ingest` keeps the durable row
 * in ITS OWN database. Commenting the outcome on the GitHub issue tells the
 * repo what happened; it does not tell the app. `--callback-url` closes that
 * loop: when the run reaches a terminal outcome, `patchback ci` POSTs a small
 * signed body to the app's endpoint so the row can move off "filed" and show
 * the PR link and the plain-language summary to the person who reported it.
 *
 * Four rules shape everything here:
 *
 * 1. **Signed or not sent.** The receiving endpoint has no user session on this
 *    request, so the HMAC is the whole authorization. If a URL is configured
 *    and no secret resolves, that is a loud CONFIG ERROR — never an unsigned
 *    POST, which would train an integrator to accept unauthenticated writes.
 * 2. **https, or loopback http.** `isSafeHttpUrl` keeps out `javascript:` /
 *    `data:` / credentialed URLs but permits plain http to any host; a signed
 *    outcome (PR url, summary) travelling in clear text over the public
 *    internet is not acceptable, so https is required except on localhost,
 *    where http keeps local testing workable.
 * 3. **Best effort, never fatal.** A dead endpoint must not turn a merged-ready
 *    PR into a failed job. Bounded timeout, ONE retry on a transport error or
 *    5xx (a 4xx is the endpoint's considered answer — retrying it is noise),
 *    one log line, and the run's own exit code is returned unchanged.
 * 4. **No secrets anywhere near a log.** The signature travels in the header
 *    only; failures log the target ORIGIN, never the full URL (a path or query
 *    may carry a per-tenant token) and never the secret.
 */

/** Body of the outcome callback. Serialized exactly once, then signed. */
export interface CallbackPayload {
  /** The integrator's own id, echoed from the signed marker. */
  feedbackId: string;
  /** The CI outcome this run reached. */
  status: CiOutcome;
  /** The triggering issue. */
  issueNumber: number;
  prUrl?: string;
  /** Plain-language "what changed", for the reporter to read. */
  userSummary?: string;
  error?: string;
}

/** A validated callback destination plus the secret it is signed with. */
export interface CallbackTarget {
  url: string;
  secret: string;
}

/** Which env var supplied the secret — for operator-facing logs only. */
export type CallbackSecretSource = 'callback' | 'signing';

export interface ResolveCallbackTargetInput {
  /** `--callback-url` or `PATCHBACK_CALLBACK_URL`. Absent ⇒ feature is off. */
  url?: string | undefined;
  /** `PATCHBACK_CALLBACK_SECRET` — the dedicated, stricter option. */
  callbackSecret?: string | undefined;
  /** `PATCHBACK_SIGNING_SECRET` — the simple path: reuse the marker secret. */
  signingSecret?: string | undefined;
}

/** Minimal structural type for `fetch`, so tests inject a spy (no network). */
export type CallbackFetch = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number }>;

export type CallbackFailureReason =
  /** Endpoint answered non-2xx. */
  | 'http-error'
  /** DNS, TLS, socket, offline — or no usable `fetch`. */
  | 'network-error'
  /** Exceeded `timeoutMs`. */
  | 'timeout';

export interface CallbackDelivery {
  delivered: boolean;
  /** 1 or 2 — the retry is at most one. */
  attempts: number;
  status?: number;
  reason?: CallbackFailureReason;
}

export interface SendCallbackOptions {
  target: CallbackTarget;
  payload: CallbackPayload;
  /** Injectable fetch. Defaults to the global `fetch`. */
  fetch?: CallbackFetch;
  /** Per-attempt timeout. Default 10s. */
  timeoutMs?: number;
  /** Line sink; only ever receives the target ORIGIN, never secrets. */
  log?: (line: string) => void;
  /** Backoff before the single retry. Default 1s. */
  retryDelayMs?: number;
  /** Sleep injection, so tests do not wait. */
  sleep?: (ms: number) => Promise<void>;
}

export const DEFAULT_CALLBACK_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_DELAY_MS = 1_000;
const MAX_ATTEMPTS = 2;

/** Hosts for which plain http is still allowed (local development). */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Validate a callback URL: absolute https, or http on loopback. Throws a
 * `CliError` (loud config failure) rather than returning a flag, because a
 * mistyped callback URL should stop the operator, not silently disable the
 * feature they just asked for.
 */
export function validateCallbackUrl(value: string): string {
  const url = value.trim();
  if (!isSafeHttpUrl(url)) {
    throw new CliError(
      `--callback-url must be an absolute http(s) URL without embedded credentials, got "${redactUrl(url)}".`,
    );
  }
  const parsed = new URL(url);
  if (parsed.protocol === 'https:') {
    return url;
  }
  if (parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)) {
    return url;
  }
  throw new CliError(
    `--callback-url must use https (got "${parsed.protocol}//${parsed.host}"). ` +
      'Plain http is accepted only for localhost / 127.0.0.1 so you can test ' +
      'the callback locally; the outcome body is signed but not encrypted, so ' +
      'it must not cross the public internet in clear text.',
  );
}

/**
 * Resolve the callback destination from the flag/env inputs. Returns
 * `undefined` when no URL is configured (the feature stays entirely off, and
 * `patchback ci` behaves exactly as it did before this flag existed).
 */
export function resolveCallbackTarget(
  input: ResolveCallbackTargetInput,
): (CallbackTarget & { secretSource: CallbackSecretSource }) | undefined {
  const rawUrl = input.url?.trim();
  if (rawUrl === undefined || rawUrl === '') {
    return undefined;
  }
  const url = validateCallbackUrl(rawUrl);

  const callbackSecret = nonEmpty(input.callbackSecret);
  if (callbackSecret !== undefined) {
    return { url, secret: callbackSecret, secretSource: 'callback' };
  }
  const signingSecret = nonEmpty(input.signingSecret);
  if (signingSecret !== undefined) {
    return { url, secret: signingSecret, secretSource: 'signing' };
  }
  throw new CliError(
    'A callback URL is configured but no callback secret is set, and an ' +
      'unsigned callback is never sent. Set PATCHBACK_CALLBACK_SECRET (a ' +
      'dedicated secret — the stricter option, so a leak of one key does not ' +
      'grant the other) or PATCHBACK_SIGNING_SECRET (the simple path: reuse ' +
      'the marker secret). Whichever you choose must match the secret your ' +
      'callback endpoint verifies with.',
  );
}

/** Deterministic JSON for the callback body. Signed EXACTLY as sent. */
export function serializeCallbackBody(payload: CallbackPayload): string {
  const body: Record<string, unknown> = {
    feedbackId: payload.feedbackId,
    status: payload.status,
    issueNumber: payload.issueNumber,
  };
  if (payload.prUrl !== undefined) body.prUrl = payload.prUrl;
  if (payload.userSummary !== undefined) body.userSummary = payload.userSummary;
  if (payload.error !== undefined) body.error = payload.error;
  return JSON.stringify(body);
}

/**
 * POST the signed outcome. NEVER throws and never rejects: the caller reports
 * the run's real outcome regardless of what happens here.
 */
export async function sendCallback(
  options: SendCallbackOptions,
): Promise<CallbackDelivery> {
  const log = options.log ?? ((): void => {});
  const origin = originOf(options.target.url);
  const body = serializeCallbackBody(options.payload);
  // Sign the EXACT bytes that are sent; the receiver verifies before parsing.
  const signature = signCallbackBody(body, options.target.secret);
  const doFetch =
    options.fetch ?? (globalThis.fetch as unknown as CallbackFetch | undefined);

  if (typeof doFetch !== 'function') {
    log(
      `patchback ci: outcome callback to ${origin} not sent — this runtime has ` +
        'no global fetch (Node 20+ is required). The run outcome is unchanged.',
    );
    return { delivered: false, attempts: 0, reason: 'network-error' };
  }

  const sleep =
    options.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => setTimeout(resolve, ms)));

  let last: CallbackDelivery = { delivered: false, attempts: 0 };
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const result = await postOnce(
      doFetch,
      options.target.url,
      body,
      signature,
      options.timeoutMs ?? DEFAULT_CALLBACK_TIMEOUT_MS,
    );
    last = { ...result, attempts: attempt };
    if (last.delivered) {
      log(
        `patchback ci: outcome callback delivered to ${origin} ` +
          `(${options.payload.status}${attempt > 1 ? `, attempt ${attempt}` : ''}).`,
      );
      return last;
    }
    // A 4xx is the endpoint's considered answer (bad signature, unknown id,
    // wrong route) — repeating it changes nothing. Transport failures and 5xx
    // are worth exactly one more try.
    const retryable =
      last.reason !== 'http-error' ||
      (last.status !== undefined && last.status >= 500);
    if (!retryable || attempt === MAX_ATTEMPTS) {
      break;
    }
    await sleep(options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  }

  log(callbackFailureLine(origin, last));
  return last;
}

async function postOnce(
  doFetch: CallbackFetch,
  url: string,
  body: string,
  signature: string,
  timeoutMs: number,
): Promise<Omit<CallbackDelivery, 'attempts'>> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await doFetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'user-agent': 'patchback-ci',
        // The signature travels in the header ONLY — never in the URL, where
        // it would land in the endpoint's access logs.
        [PATCHBACK_SIGNATURE_HEADER]: signature,
      },
      body,
      signal: controller.signal,
    });
    if (response.ok) {
      return { delivered: true, status: response.status };
    }
    return { delivered: false, status: response.status, reason: 'http-error' };
  } catch {
    return { delivered: false, reason: timedOut ? 'timeout' : 'network-error' };
  } finally {
    clearTimeout(timer);
  }
}

function callbackFailureLine(
  origin: string,
  delivery: CallbackDelivery,
): string {
  const detail =
    delivery.reason === 'http-error'
      ? `HTTP ${delivery.status ?? '?'}`
      : (delivery.reason ?? 'network-error');
  const tries = delivery.attempts === 1 ? '1 attempt' : '2 attempts';
  return (
    `patchback ci: outcome callback to ${origin} failed after ${tries} (${detail}). ` +
    'The run outcome is unchanged — reconcile from the pull request or the issue comment.'
  );
}

/** Origin only: a path or query may carry a per-tenant token. */
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return 'the callback endpoint';
  }
}

/** For the invalid-URL error: show scheme+host at most, never a query string. */
function redactUrl(value: string): string {
  const cut = value.split(/[?#]/, 1)[0] ?? '';
  return cut.length > 120 ? `${cut.slice(0, 117)}…` : cut;
}

function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}
