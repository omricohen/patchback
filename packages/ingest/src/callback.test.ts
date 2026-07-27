import { describe, expect, it } from 'vitest';

import {
  CALLBACK_SIGNATURE_PREFIX,
  PATCHBACK_SIGNATURE_HEADER,
  signCallbackBody,
  verifyCallbackSignature,
} from './callback.js';

const SECRET = 'callback-secret-0123456789abcdef';
const BODY = JSON.stringify({
  feedbackId: 'fb_test_0001',
  state: 'pr.opened',
  prUrl: 'https://github.com/acme/example-repo/pull/7',
  userSummary: 'Fixed the heading spelling on the cancel page.',
});

describe('callback signatures', () => {
  it('exports the header convention', () => {
    expect(PATCHBACK_SIGNATURE_HEADER).toBe('x-patchback-signature');
    expect(CALLBACK_SIGNATURE_PREFIX).toBe('sha256=');
  });

  it('round trips', () => {
    const signature = signCallbackBody(BODY, SECRET);
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyCallbackSignature(BODY, signature, SECRET)).toBe(true);
  });

  it('accepts the same bytes as a buffer', () => {
    const signature = signCallbackBody(Buffer.from(BODY, 'utf8'), SECRET);
    expect(verifyCallbackSignature(BODY, signature, SECRET)).toBe(true);
  });

  it('is deterministic and secret-dependent', () => {
    expect(signCallbackBody(BODY, SECRET)).toBe(signCallbackBody(BODY, SECRET));
    expect(signCallbackBody(BODY, SECRET)).not.toBe(
      signCallbackBody(BODY, `${SECRET}x`),
    );
  });

  it('fails closed on a tampered body', () => {
    const signature = signCallbackBody(BODY, SECRET);
    const tampered = BODY.replace('pr.opened', 'patch.shipped');
    expect(verifyCallbackSignature(tampered, signature, SECRET)).toBe(false);
  });

  it.each([
    ['a wrong secret', signCallbackBody(BODY, SECRET), 'other-secret'],
    ['a missing signature', undefined, SECRET],
    ['a null signature', null, SECRET],
    ['an unprefixed hex digest', 'a'.repeat(64), SECRET],
    ['a truncated digest', 'sha256=abc', SECRET],
    ['a non-hex digest', `sha256=${'z'.repeat(64)}`, SECRET],
    ['an empty secret', signCallbackBody(BODY, SECRET), ''],
  ])('fails closed on %s', (_label, signature, secret) => {
    expect(verifyCallbackSignature(BODY, signature, secret)).toBe(false);
  });

  it('tolerates surrounding whitespace and header casing of the digest', () => {
    const signature = signCallbackBody(BODY, SECRET);
    expect(verifyCallbackSignature(BODY, ` ${signature} `, SECRET)).toBe(true);
    expect(
      verifyCallbackSignature(
        BODY,
        signature.toUpperCase().replace('SHA256', 'sha256'),
        SECRET,
      ),
    ).toBe(true);
  });

  it('refuses to sign with an empty secret', () => {
    expect(() => signCallbackBody(BODY, '')).toThrow(TypeError);
  });
});
