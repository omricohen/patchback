import {
  PATCHBACK_SIGNATURE_HEADER,
  verifyCallbackSignature,
} from '@patchback/ingest';
import { describe, expect, it } from 'vitest';

import {
  resolveCallbackTarget,
  sendCallback,
  serializeCallbackBody,
  validateCallbackUrl,
  type CallbackFetch,
  type CallbackPayload,
} from './callback.js';
import { CliError } from './errors.js';

const SECRET = 'callback-secret-0123456789abcdef';
const URL_OK = 'https://app.example.com/api/patchback/callback';

const PAYLOAD: CallbackPayload = {
  feedbackId: 'fb-000001',
  status: 'patched',
  issueNumber: 42,
  prUrl: 'https://github.com/acme/webapp/pull/7',
  userSummary: 'The export button now reads Export.',
};

interface Recorded {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function recordingFetch(
  responses: Array<{ ok: boolean; status: number } | 'throw'>,
): { fetch: CallbackFetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  let index = 0;
  const fetch: CallbackFetch = (url, init) => {
    calls.push({ url, headers: init.headers, body: init.body });
    const next = responses[Math.min(index, responses.length - 1)];
    index += 1;
    if (next === 'throw' || next === undefined) {
      return Promise.reject(new Error('socket hang up'));
    }
    return Promise.resolve(next);
  };
  return { fetch, calls };
}

const noWait = (): Promise<void> => Promise.resolve();

describe('validateCallbackUrl — https, or http on loopback only', () => {
  it('accepts https', () => {
    expect(validateCallbackUrl(URL_OK)).toBe(URL_OK);
  });

  it.each([
    'http://localhost:3000/api/patchback/callback',
    'http://127.0.0.1:8787/cb',
  ])('accepts http on loopback (%s) so local testing works', (url) => {
    expect(validateCallbackUrl(url)).toBe(url);
  });

  it('rejects plain http to a public host — a signed body is not an encrypted one', () => {
    expect(() => validateCallbackUrl('http://app.example.com/cb')).toThrow(
      CliError,
    );
    expect(() => validateCallbackUrl('http://app.example.com/cb')).toThrow(
      /must use https/,
    );
  });

  it.each([
    'javascript:alert(1)',
    'data:text/plain,hi',
    'ftp://files.example.com/cb',
    'file:///etc/hosts',
    '/api/patchback/callback',
    'app.example.com/cb',
    'https://user:pass@app.example.com/cb',
  ])('rejects %s', (url) => {
    expect(() => validateCallbackUrl(url)).toThrow(CliError);
  });

  it('does not echo a query string back in the error (it may carry a token)', () => {
    let message = '';
    try {
      validateCallbackUrl('http://app.example.com/cb?token=super-secret-value');
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).not.toContain('super-secret-value');
  });
});

describe('resolveCallbackTarget — off by default, never unsigned', () => {
  it('returns undefined when no URL is configured', () => {
    expect(resolveCallbackTarget({})).toBeUndefined();
    expect(resolveCallbackTarget({ url: '' })).toBeUndefined();
    expect(
      resolveCallbackTarget({ url: '   ', signingSecret: SECRET }),
    ).toBeUndefined();
  });

  it('prefers PATCHBACK_CALLBACK_SECRET (the dedicated, stricter secret)', () => {
    expect(
      resolveCallbackTarget({
        url: URL_OK,
        callbackSecret: SECRET,
        signingSecret: 'marker-secret',
      }),
    ).toEqual({ url: URL_OK, secret: SECRET, secretSource: 'callback' });
  });

  it('falls back to PATCHBACK_SIGNING_SECRET (the simple path)', () => {
    expect(
      resolveCallbackTarget({ url: URL_OK, signingSecret: 'marker-secret' }),
    ).toEqual({
      url: URL_OK,
      secret: 'marker-secret',
      secretSource: 'signing',
    });
  });

  it('a URL with NO resolvable secret is a loud config error, never an unsigned POST', () => {
    expect(() => resolveCallbackTarget({ url: URL_OK })).toThrow(CliError);
    expect(() => resolveCallbackTarget({ url: URL_OK })).toThrow(
      /PATCHBACK_CALLBACK_SECRET/,
    );
    expect(() =>
      resolveCallbackTarget({
        url: URL_OK,
        callbackSecret: '',
        signingSecret: '',
      }),
    ).toThrow(/unsigned callback is never sent/);
  });

  it('validates the URL even when a secret is present', () => {
    expect(() =>
      resolveCallbackTarget({
        url: 'http://app.example.com/cb',
        callbackSecret: SECRET,
      }),
    ).toThrow(/must use https/);
  });
});

describe('serializeCallbackBody', () => {
  it('carries the documented shape and omits absent optionals', () => {
    expect(
      JSON.parse(
        serializeCallbackBody({
          feedbackId: 'fb-1',
          status: 'needs_human',
          issueNumber: 9,
        }),
      ),
    ).toEqual({ feedbackId: 'fb-1', status: 'needs_human', issueNumber: 9 });
  });

  it('includes prUrl, userSummary and error when present', () => {
    expect(
      JSON.parse(serializeCallbackBody({ ...PAYLOAD, error: 'lint failed' })),
    ).toEqual({
      feedbackId: 'fb-000001',
      status: 'patched',
      issueNumber: 42,
      prUrl: 'https://github.com/acme/webapp/pull/7',
      userSummary: 'The export button now reads Export.',
      error: 'lint failed',
    });
  });
});

describe('sendCallback — the signature', () => {
  it('signs the EXACT sent bytes; verifyCallbackSignature round-trips', async () => {
    const { fetch, calls } = recordingFetch([{ ok: true, status: 200 }]);
    const delivery = await sendCallback({
      target: { url: URL_OK, secret: SECRET },
      payload: PAYLOAD,
      fetch,
      sleep: noWait,
    });

    expect(delivery).toEqual({ delivered: true, attempts: 1, status: 200 });
    const call = calls[0];
    expect(call?.url).toBe(URL_OK);
    const signature = call?.headers[PATCHBACK_SIGNATURE_HEADER];
    expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(verifyCallbackSignature(call?.body ?? '', signature, SECRET)).toBe(
      true,
    );
    expect(call?.headers['content-type']).toBe('application/json');
  });

  it('a tampered body no longer verifies (the receiver rejects it)', async () => {
    const { fetch, calls } = recordingFetch([{ ok: true, status: 200 }]);
    await sendCallback({
      target: { url: URL_OK, secret: SECRET },
      payload: PAYLOAD,
      fetch,
      sleep: noWait,
    });
    const call = calls[0];
    const tampered = (call?.body ?? '').replace(
      '/pull/7',
      '/pull/7-attacker-controlled',
    );
    expect(tampered).not.toBe(call?.body);
    expect(
      verifyCallbackSignature(
        tampered,
        call?.headers[PATCHBACK_SIGNATURE_HEADER],
        SECRET,
      ),
    ).toBe(false);
    // A different secret does not verify either.
    expect(
      verifyCallbackSignature(
        call?.body ?? '',
        call?.headers[PATCHBACK_SIGNATURE_HEADER],
        'some-other-secret',
      ),
    ).toBe(false);
  });

  it('never puts the signature or the secret in the URL', async () => {
    const { fetch, calls } = recordingFetch([{ ok: true, status: 200 }]);
    await sendCallback({
      target: { url: URL_OK, secret: SECRET },
      payload: PAYLOAD,
      fetch,
      sleep: noWait,
    });
    expect(calls[0]?.url).toBe(URL_OK);
    expect(calls[0]?.url).not.toContain(SECRET);
    expect(calls[0]?.url).not.toContain('sha256=');
  });
});

describe('sendCallback — best effort: one retry, never throws', () => {
  it('retries ONCE on 5xx and then gives up', async () => {
    const lines: string[] = [];
    const { fetch, calls } = recordingFetch([
      { ok: false, status: 503 },
      { ok: false, status: 503 },
      { ok: false, status: 503 },
    ]);
    const delivery = await sendCallback({
      target: { url: URL_OK, secret: SECRET },
      payload: PAYLOAD,
      fetch,
      log: (line) => lines.push(line),
      sleep: noWait,
    });

    expect(calls).toHaveLength(2); // exactly one retry
    expect(delivery).toEqual({
      delivered: false,
      attempts: 2,
      status: 503,
      reason: 'http-error',
    });
    expect(lines).toHaveLength(1); // a single clear line
    expect(lines[0]).toContain('failed after 2 attempts');
    expect(lines[0]).toContain('HTTP 503');
    expect(lines[0]).toContain('outcome is unchanged');
  });

  it('succeeds on the retry after a 500', async () => {
    const { fetch, calls } = recordingFetch([
      { ok: false, status: 500 },
      { ok: true, status: 204 },
    ]);
    const delivery = await sendCallback({
      target: { url: URL_OK, secret: SECRET },
      payload: PAYLOAD,
      fetch,
      sleep: noWait,
    });
    expect(calls).toHaveLength(2);
    expect(delivery.delivered).toBe(true);
    expect(delivery.attempts).toBe(2);
  });

  it('does NOT retry a 4xx — that is the endpoint answering, not a blip', async () => {
    for (const status of [400, 403, 404, 422]) {
      const { fetch, calls } = recordingFetch([{ ok: false, status }]);
      const delivery = await sendCallback({
        target: { url: URL_OK, secret: SECRET },
        payload: PAYLOAD,
        fetch,
        sleep: noWait,
      });
      expect(calls).toHaveLength(1);
      expect(delivery).toEqual({
        delivered: false,
        attempts: 1,
        status,
        reason: 'http-error',
      });
    }
  });

  it('retries once on a transport error and resolves (never throws)', async () => {
    const lines: string[] = [];
    const { fetch, calls } = recordingFetch(['throw']);
    const delivery = await sendCallback({
      target: { url: URL_OK, secret: SECRET },
      payload: PAYLOAD,
      fetch,
      log: (line) => lines.push(line),
      sleep: noWait,
    });
    expect(calls).toHaveLength(2);
    expect(delivery).toEqual({
      delivered: false,
      attempts: 2,
      reason: 'network-error',
    });
    expect(lines[0]).toContain('network-error');
  });

  it('bounds a hanging endpoint with the timeout and still resolves', async () => {
    const hanging: CallbackFetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(new Error('aborted')),
        );
      });
    const delivery = await sendCallback({
      target: { url: URL_OK, secret: SECRET },
      payload: PAYLOAD,
      fetch: hanging,
      timeoutMs: 5,
      sleep: noWait,
    });
    expect(delivery.delivered).toBe(false);
    expect(delivery.reason).toBe('timeout');
    expect(delivery.attempts).toBe(2);
  });

  it('logs the ORIGIN only — never the secret, the signature, or the path/query', async () => {
    const lines: string[] = [];
    const { fetch } = recordingFetch([{ ok: false, status: 500 }]);
    await sendCallback({
      target: {
        url: 'https://app.example.com/api/patchback/callback?tenant=t-secret',
        secret: SECRET,
      },
      payload: PAYLOAD,
      fetch,
      log: (line) => lines.push(line),
      sleep: noWait,
    });
    const joined = lines.join('\n');
    expect(joined).toContain('https://app.example.com');
    expect(joined).not.toContain(SECRET);
    expect(joined).not.toContain('t-secret');
    expect(joined).not.toContain('sha256=');
  });
});
