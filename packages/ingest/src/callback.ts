import { hmacHex, constantTimeHexEqual } from './hmac.js';

/**
 * Callback signatures — the return leg of bring-your-own-UI mode.
 *
 * The Action finishes a job and reports the outcome (PR url, plain-language
 * summary, final state) back into the app's own database by POSTing to an
 * endpoint the app exposes. There is no user session on that request: the
 * caller is a workflow run. So the request authenticates itself the same way
 * the marker does — an HMAC-SHA256 over the RAW body bytes under a shared
 * secret, compared in constant time.
 *
 * Sign and verify over the raw bytes, BEFORE any JSON parsing and after none
 * of it: re-serializing a parsed body changes the bytes and breaks the
 * signature (and would let a body the app never authenticated slip through).
 * In Express that means `express.raw()` on this route; in a Next route handler
 * it means `await request.text()`.
 */

/** Header the signature travels in. */
export const PATCHBACK_SIGNATURE_HEADER = 'x-patchback-signature';

/** Algorithm prefix on the header value, matching the GitHub convention. */
export const CALLBACK_SIGNATURE_PREFIX = 'sha256=';

const SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/i;

/** `sha256=<hex>` HMAC of the raw callback body. */
export function signCallbackBody(
  rawBody: string | Uint8Array,
  secret: string,
): string {
  if (typeof secret !== 'string' || secret === '') {
    throw new TypeError('signCallbackBody requires a non-empty secret');
  }
  return `${CALLBACK_SIGNATURE_PREFIX}${hmacHex(secret, toUtf8(rawBody))}`;
}

/**
 * Constant-time check of a callback signature. Fails closed on a missing,
 * malformed, or wrong signature, and on an empty secret — never throws, so a
 * request handler can treat the boolean as the whole authorization decision.
 */
export function verifyCallbackSignature(
  rawBody: string | Uint8Array,
  signature: string | undefined | null,
  secret: string,
): boolean {
  if (typeof secret !== 'string' || secret === '') {
    return false;
  }
  if (typeof signature !== 'string') {
    return false;
  }
  const given = SIGNATURE_RE.exec(signature.trim())?.[1];
  if (given === undefined) {
    return false;
  }
  return constantTimeHexEqual(hmacHex(secret, toUtf8(rawBody)), given);
}

function toUtf8(rawBody: string | Uint8Array): string {
  return typeof rawBody === 'string'
    ? rawBody
    : Buffer.from(rawBody).toString('utf8');
}
