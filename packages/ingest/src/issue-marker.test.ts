import { describe, expect, it } from 'vitest';

import {
  buildSignedIssueBody,
  hashFeedbackContent,
  signIssueMarker,
  verifyIssueMarker,
} from './issue-marker.js';

/**
 * The marker wire format is a FROZEN cross-version contract: an app's backend
 * signs with the version of this package it has installed, and a workflow in
 * the target repo verifies with whatever version `patchback ci` ships. A byte
 * change here silently breaks every deployed pair.
 *
 * This vector was generated from the implementation as it stood when the code
 * moved out of `@patchback/api`, and pins that behaviour byte for byte. Do not
 * "fix" it to match new output — a mismatch means the change is breaking.
 */
const VECTOR_INPUT = {
  feedbackText: 'The heading on the cancel page is misspelled.',
  tier: 'insider',
  repo: 'acme/example-repo',
  feedbackId: 'fb_test_0001',
  issuedAt: '2026-01-01T00:00:00.000Z',
  secret: 'test-signing-secret-0123456789abcdef',
} as const;

const VECTOR_BODY =
  'The heading on the cancel page is misspelled.\n\n<!-- patchback:v1\npayload=eyJjb250ZW50SGFzaCI6IjZhODQyMTU4ZTUzODA3MGIxZmI2ZTg2MzIyY2Q1YTQ0OWVmYzMzMzg4NjI5MDNmOTQ3ODk1NTkwZjQ1NmE2ODEiLCJmZWVkYmFja0lkIjoiZmJfdGVzdF8wMDAxIiwiaXNzdWVkQXQiOiIyMDI2LTAxLTAxVDAwOjAwOjAwLjAwMFoiLCJyZXBvIjoiYWNtZS9leGFtcGxlLXJlcG8iLCJ0aWVyIjoiaW5zaWRlciIsInYiOjF9\nsig=aff694c6d4ad7db9321e34e59efaa8464f2e20a07b07efa8eccad85c2c732c3d\n-->\n';

describe('frozen wire format', () => {
  it('reproduces the reference vector byte for byte', () => {
    const { body } = buildSignedIssueBody(VECTOR_INPUT);
    expect(body).toBe(VECTOR_BODY);
  });

  it('signs the vector payload to the same signature', () => {
    const { payload } = buildSignedIssueBody(VECTOR_INPUT);
    expect(payload).toEqual({
      v: 1,
      feedbackId: 'fb_test_0001',
      tier: 'insider',
      issuedAt: '2026-01-01T00:00:00.000Z',
      repo: 'acme/example-repo',
      contentHash:
        '6a842158e538070b1fb6e86322cd5a449efc3338862903f947895590f456a681',
    });
    expect(signIssueMarker(payload, VECTOR_INPUT.secret)).toBe(
      VECTOR_BODY.slice(
        VECTOR_BODY.indexOf('<!-- patchback:v1'),
        VECTOR_BODY.length - 1,
      ),
    );
  });

  it('verifies the reference body against the same secret and repo', () => {
    const result = verifyIssueMarker(
      VECTOR_BODY,
      VECTOR_INPUT.secret,
      VECTOR_INPUT.repo,
      { now: () => new Date('2026-01-01T01:00:00.000Z') },
    );
    expect(result).toEqual({
      ok: true,
      payload: {
        v: 1,
        feedbackId: 'fb_test_0001',
        tier: 'insider',
        issuedAt: '2026-01-01T00:00:00.000Z',
        repo: 'acme/example-repo',
        contentHash:
          '6a842158e538070b1fb6e86322cd5a449efc3338862903f947895590f456a681',
      },
      feedbackText: VECTOR_INPUT.feedbackText,
    });
  });

  it('hashes feedback content stably', () => {
    expect(hashFeedbackContent(VECTOR_INPUT.feedbackText)).toBe(
      '6a842158e538070b1fb6e86322cd5a449efc3338862903f947895590f456a681',
    );
    // CRLF and surrounding whitespace normalize away, so the hash the ingest
    // signs matches the section the Action re-extracts from a rendered body.
    expect(hashFeedbackContent('  a\r\nb  ')).toBe(hashFeedbackContent('a\nb'));
  });
});

/**
 * The exhaustive tamper battery lives in `packages/api/src/issue-marker.test.ts`
 * and runs against this same implementation through the api's re-export. What
 * follows is the smoke check that the boundary still fails closed from the
 * package's own entry point.
 */
describe('fails closed', () => {
  const now = () => new Date('2026-01-01T01:00:00.000Z');

  it('rejects a wrong secret', () => {
    expect(
      verifyIssueMarker(VECTOR_BODY, 'not-the-secret', VECTOR_INPUT.repo, {
        now,
      }),
    ).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects the marker pasted onto different text', () => {
    const moved = VECTOR_BODY.replace(
      VECTOR_INPUT.feedbackText,
      'Delete every order in the database.',
    );
    expect(
      verifyIssueMarker(moved, VECTOR_INPUT.secret, VECTOR_INPUT.repo, { now }),
    ).toEqual({ ok: false, reason: 'content_mismatch' });
  });

  it('rejects a replay into another repository', () => {
    expect(
      verifyIssueMarker(VECTOR_BODY, VECTOR_INPUT.secret, 'attacker/other', {
        now,
      }),
    ).toEqual({ ok: false, reason: 'repo_mismatch' });
  });

  it('rejects a stale marker', () => {
    expect(
      verifyIssueMarker(VECTOR_BODY, VECTOR_INPUT.secret, VECTOR_INPUT.repo, {
        now: () => new Date('2026-01-08T00:00:00.000Z'),
      }),
    ).toEqual({ ok: false, reason: 'stale' });
  });

  it('rejects a body with no marker at all', () => {
    expect(
      verifyIssueMarker(
        'just some text',
        VECTOR_INPUT.secret,
        VECTOR_INPUT.repo,
        {
          now,
        },
      ),
    ).toEqual({ ok: false, reason: 'absent' });
  });
});
