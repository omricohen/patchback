import { describe, expect, it } from 'vitest';

import { buildSignedIssueBody } from '@patchback/api';
import {
  createFakeGitHubClient,
  createFakePipeline,
  createScriptedModelCaller,
  type FakeGitHubClient,
  type FakePipeline,
  type ScriptedTriage,
} from '@patchback/api/testing';
import {
  PATCHBACK_SIGNATURE_HEADER,
  verifyCallbackSignature,
} from '@patchback/ingest';
import type { PatchPipelineResult } from '@patchback/api';
import type { TrustTier } from '@patchback/types';

import type { CallbackFetch } from '../src/callback.js';
import { runCi, type CiIssueEvent, type CiSeams } from '../src/ci.js';
import { CliError } from '../src/errors.js';
import type { PatchbackConfig } from '../src/config-file.js';

/**
 * `patchback ci --callback-url` — the return leg for an app that files feedback
 * from its own UI. Everything here runs over a spy `fetch`: no network.
 *
 * The properties pinned below are the ones an integrator depends on:
 * the callback fires on EVERY terminal outcome (a "needs a person" answer is
 * as useful to their UI as a PR link), never on the neutral marker rejection,
 * carries a signature their own `verifyCallbackSignature` accepts, and can
 * fail in any way at all without changing what the job reports.
 */

const REPO = 'acme/webapp';
const SIGNING_SECRET = 'ci-signing-secret-0123456789abc';
const CALLBACK_SECRET = 'ci-callback-secret-0123456789ab';
const CALLBACK_URL = 'https://app.example.com/api/patchback/callback';
const NOW = new Date('2026-07-19T12:00:00.000Z');
const now = (): Date => NOW;
const CONFIG: PatchbackConfig = { repo: REPO };
const ISSUE_NUMBER = 42;
const FEEDBACK_ID = 'fb-ci-000001';

function signedEvent(overrides?: {
  tier?: TrustTier;
  secret?: string;
}): CiIssueEvent {
  const { body } = buildSignedIssueBody({
    feedbackText: 'The Export button label says "Exprot".',
    tier: overrides?.tier ?? 'insider',
    repo: REPO,
    feedbackId: FEEDBACK_ID,
    issuedAt: NOW.toISOString(),
    secret: overrides?.secret ?? SIGNING_SECRET,
  });
  return { issue: { number: ISSUE_NUMBER, body } };
}

interface Posted {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function spyFetch(
  responses?: Array<{ ok: boolean; status: number } | 'throw'>,
): {
  fetch: CallbackFetch;
  posts: Posted[];
} {
  const posts: Posted[] = [];
  const scripted = responses ?? [{ ok: true, status: 200 }];
  let index = 0;
  const fetch: CallbackFetch = (url, init) => {
    posts.push({ url, headers: init.headers, body: init.body });
    const next = scripted[Math.min(index, scripted.length - 1)];
    index += 1;
    if (next === 'throw' || next === undefined) {
      return Promise.reject(new Error('ECONNREFUSED'));
    }
    return Promise.resolve(next);
  };
  return { fetch, posts };
}

function fakes(
  script: ScriptedTriage[] = [{ classification: 'patchable' }],
  pipelineResult?: PatchPipelineResult,
): { seams: CiSeams; github: FakeGitHubClient; pipeline: FakePipeline } {
  const github = createFakeGitHubClient({ owner: 'acme', repo: 'webapp' });
  const pipeline = createFakePipeline(pipelineResult);
  const { callModel } = createScriptedModelCaller(script);
  return {
    seams: { callModel, githubClient: github, pipeline },
    github,
    pipeline,
  };
}

const noWait = (): Promise<void> => Promise.resolve();

function parsePosted(posts: Posted[]): Record<string, unknown> {
  return JSON.parse(posts[0]?.body ?? '{}') as Record<string, unknown>;
}

describe('patchback ci — no --callback-url: byte-identical to before the flag', () => {
  it('makes NO outbound request and returns the same result and comments', async () => {
    const { seams, github, pipeline } = fakes();
    const { fetch, posts } = spyFetch();
    const result = await runCi({
      config: CONFIG,
      repo: REPO,
      event: signedEvent(),
      // Both secrets present; still nothing is sent without a URL.
      secrets: {
        signingSecret: SIGNING_SECRET,
        callbackSecret: CALLBACK_SECRET,
      },
      seams: { ...seams, fetch },
      now,
    });

    expect(posts).toEqual([]);
    expect(result.outcome).toBe('patched');
    expect(result.branch).toBe(`patchback/job-${FEEDBACK_ID}`);
    expect(pipeline.runs).toHaveLength(1);
    expect(github.callLog).toEqual(['createIssueComment']);
    expect(github.comments[0]?.issueNumber).toBe(ISSUE_NUMBER);
    expect(github.comments[0]?.body).toContain('never merges');
  });

  it('sends nothing on the neutral exit either', async () => {
    const { seams, github } = fakes();
    const { fetch, posts } = spyFetch();
    const result = await runCi({
      config: CONFIG,
      repo: REPO,
      event: { issue: { number: ISSUE_NUMBER, body: 'a plain issue body' } },
      secrets: { signingSecret: SIGNING_SECRET },
      seams: { ...seams, fetch },
      now,
    });
    expect(result.outcome).toBe('neutral');
    expect(posts).toEqual([]);
    expect(github.callLog).toEqual([]);
  });
});

describe('patchback ci --callback-url — fires on every terminal outcome', () => {
  it('patched: signed body carries the PR url and the plain-language summary', async () => {
    const { seams, github } = fakes([{ classification: 'patchable' }], {
      ok: true,
      branch: `patchback/job-${FEEDBACK_ID}`,
      prNumber: 777,
      prUrl: 'https://github.com/acme/webapp/pull/777',
      userSummary: 'The export button now reads Export instead of Exprot.',
      repairAttempts: 0,
    });
    const { fetch, posts } = spyFetch();
    const result = await runCi({
      config: CONFIG,
      repo: REPO,
      event: signedEvent(),
      secrets: {
        signingSecret: SIGNING_SECRET,
        callbackSecret: CALLBACK_SECRET,
      },
      seams: { ...seams, fetch },
      callbackUrl: CALLBACK_URL,
      now,
      sleep: noWait,
    });

    expect(result.outcome).toBe('patched');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.url).toBe(CALLBACK_URL);
    expect(parsePosted(posts)).toEqual({
      feedbackId: FEEDBACK_ID,
      status: 'patched',
      issueNumber: ISSUE_NUMBER,
      prUrl: 'https://github.com/acme/webapp/pull/777',
      userSummary: 'The export button now reads Export instead of Exprot.',
    });

    // The integrator's own verify accepts it, over the RAW bytes we sent.
    expect(
      verifyCallbackSignature(
        posts[0]?.body ?? '',
        posts[0]?.headers[PATCHBACK_SIGNATURE_HEADER],
        CALLBACK_SECRET,
      ),
    ).toBe(true);
    // The issue comment still happens — the callback is additive.
    expect(github.comments).toHaveLength(1);
  });

  it('patch_failed: the error is reported, so the app can stop showing "in progress"', async () => {
    const { seams } = fakes([{ classification: 'patchable' }], {
      ok: false,
      error: 'the checks did not pass after one repair attempt',
      repairAttempts: 1,
    });
    const { fetch, posts } = spyFetch();
    const result = await runCi({
      config: CONFIG,
      repo: REPO,
      event: signedEvent(),
      secrets: {
        signingSecret: SIGNING_SECRET,
        callbackSecret: CALLBACK_SECRET,
      },
      seams: { ...seams, fetch },
      callbackUrl: CALLBACK_URL,
      now,
      sleep: noWait,
    });

    expect(result.outcome).toBe('patch_failed');
    expect(posts).toHaveLength(1);
    const body = parsePosted(posts);
    expect(body.status).toBe('patch_failed');
    expect(body.feedbackId).toBe(FEEDBACK_ID);
    expect(body.error).toContain('checks did not pass');
    expect(body.prUrl).toBeUndefined();
  });

  it('needs_human: an integrator needs "this needs a person" as much as a PR link', async () => {
    const { seams } = fakes([
      { classification: 'needs_human', confidence: 0.9 },
    ]);
    const { fetch, posts } = spyFetch();
    const result = await runCi({
      config: CONFIG,
      repo: REPO,
      event: signedEvent(),
      secrets: {
        signingSecret: SIGNING_SECRET,
        callbackSecret: CALLBACK_SECRET,
      },
      seams: { ...seams, fetch },
      callbackUrl: CALLBACK_URL,
      now,
      sleep: noWait,
    });

    expect(result.outcome).toBe('needs_human');
    expect(parsePosted(posts)).toEqual({
      feedbackId: FEEDBACK_ID,
      status: 'needs_human',
      issueNumber: ISSUE_NUMBER,
    });
  });

  it('needs_human via the OUTSIDER short-circuit is reported too (no model, no agent)', async () => {
    const { seams, pipeline } = fakes();
    const { fetch, posts } = spyFetch();
    const result = await runCi({
      config: CONFIG,
      repo: REPO,
      event: signedEvent({ tier: 'outsider' }),
      secrets: {
        signingSecret: SIGNING_SECRET,
        callbackSecret: CALLBACK_SECRET,
      },
      seams: { ...seams, fetch },
      callbackUrl: CALLBACK_URL,
      now,
      sleep: noWait,
    });
    expect(result.outcome).toBe('needs_human');
    expect(pipeline.runs).toEqual([]);
    expect(parsePosted(posts).status).toBe('needs_human');
  });

  it('needs_clarification is reported', async () => {
    const { seams } = fakes([
      {
        classification: 'needs_clarification',
        confidence: 0.8,
        clarifyingQuestion: 'Which button do you mean?',
      },
    ]);
    const { fetch, posts } = spyFetch();
    const result = await runCi({
      config: CONFIG,
      repo: REPO,
      event: signedEvent(),
      secrets: {
        signingSecret: SIGNING_SECRET,
        callbackSecret: CALLBACK_SECRET,
      },
      seams: { ...seams, fetch },
      callbackUrl: CALLBACK_URL,
      now,
      sleep: noWait,
    });
    expect(result.outcome).toBe('needs_clarification');
    expect(parsePosted(posts).status).toBe('needs_clarification');
  });
});

describe('patchback ci --callback-url — the neutral exit stays silent', () => {
  const rejected: Array<{ name: string; event: CiIssueEvent }> = [
    {
      name: 'absent marker (a hand-labeled issue)',
      event: { issue: { number: ISSUE_NUMBER, body: 'a plain issue body' } },
    },
    {
      name: 'attacker-signed marker',
      event: signedEvent({ secret: 'attacker-secret-000000000000' }),
    },
  ];

  for (const testCase of rejected) {
    it(`${testCase.name} → no POST at all`, async () => {
      const { seams, github } = fakes();
      const { fetch, posts } = spyFetch();
      const result = await runCi({
        config: CONFIG,
        repo: REPO,
        event: testCase.event,
        secrets: {
          signingSecret: SIGNING_SECRET,
          callbackSecret: CALLBACK_SECRET,
        },
        seams: { ...seams, fetch },
        callbackUrl: CALLBACK_URL,
        now,
        sleep: noWait,
      });
      expect(result.outcome).toBe('neutral');
      // Nothing legitimate to report — and a prober who can apply a label must
      // never be able to make the workflow emit outbound requests.
      expect(posts).toEqual([]);
      expect(github.callLog).toEqual([]);
    });
  }
});

describe('patchback ci --callback-url — configuration', () => {
  it('a callback URL with no resolvable secret fails BEFORE any triage or agent run', async () => {
    const { seams, github, pipeline } = fakes();
    const { fetch, posts } = spyFetch();
    await expect(
      runCi({
        config: CONFIG,
        repo: REPO,
        event: signedEvent(),
        secrets: { signingSecret: '' as unknown as string },
        seams: { ...seams, fetch },
        callbackUrl: CALLBACK_URL,
        now,
      }),
    ).rejects.toThrow(CliError);
    expect(posts).toEqual([]);
    expect(pipeline.runs).toEqual([]);
    expect(github.callLog).toEqual([]);
  });

  it('falls back to PATCHBACK_SIGNING_SECRET when no callback secret is set', async () => {
    const { seams } = fakes();
    const { fetch, posts } = spyFetch();
    const lines: string[] = [];
    await runCi({
      config: CONFIG,
      repo: REPO,
      event: signedEvent(),
      secrets: { signingSecret: SIGNING_SECRET },
      seams: { ...seams, fetch },
      callbackUrl: CALLBACK_URL,
      log: (line) => lines.push(line),
      now,
      sleep: noWait,
    });
    expect(
      verifyCallbackSignature(
        posts[0]?.body ?? '',
        posts[0]?.headers[PATCHBACK_SIGNATURE_HEADER],
        SIGNING_SECRET,
      ),
    ).toBe(true);
    // Said out loud, and without printing either secret.
    const joined = lines.join('\n');
    expect(joined).toContain('PATCHBACK_SIGNING_SECRET');
    expect(joined).not.toContain(SIGNING_SECRET);
  });

  it('rejects a non-https callback URL before running anything', async () => {
    const { seams, pipeline } = fakes();
    await expect(
      runCi({
        config: CONFIG,
        repo: REPO,
        event: signedEvent(),
        secrets: { signingSecret: SIGNING_SECRET },
        seams,
        callbackUrl: 'http://app.example.com/cb',
        now,
      }),
    ).rejects.toThrow(/must use https/);
    expect(pipeline.runs).toEqual([]);
  });

  it('accepts http on localhost so the loop can be tested locally', async () => {
    const { seams } = fakes();
    const { fetch, posts } = spyFetch();
    const result = await runCi({
      config: CONFIG,
      repo: REPO,
      event: signedEvent(),
      secrets: { signingSecret: SIGNING_SECRET },
      seams: { ...seams, fetch },
      callbackUrl: 'http://localhost:3000/api/patchback/callback',
      now,
      sleep: noWait,
    });
    expect(result.outcome).toBe('patched');
    expect(posts[0]?.url).toBe('http://localhost:3000/api/patchback/callback');
  });
});

describe('patchback ci --callback-url — a dead endpoint never breaks the job', () => {
  it('5xx twice: retried once, then the run still reports the PR it opened', async () => {
    const { seams, github } = fakes();
    const { fetch, posts } = spyFetch([{ ok: false, status: 500 }]);
    const lines: string[] = [];
    const result = await runCi({
      config: CONFIG,
      repo: REPO,
      event: signedEvent(),
      secrets: { signingSecret: SIGNING_SECRET },
      seams: { ...seams, fetch },
      callbackUrl: CALLBACK_URL,
      log: (line) => lines.push(line),
      now,
      sleep: noWait,
    });

    expect(posts).toHaveLength(2); // one retry, no more
    // The job outcome is exactly what it would have been with no callback.
    expect(result.outcome).toBe('patched');
    expect(result.prUrl).toContain('/pull/');
    expect(github.comments).toHaveLength(1);
    // A single failure line, and it says the outcome is untouched.
    const failures = lines.filter((l) => l.includes('callback to'));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('The run outcome is unchanged');
  });

  it('a refused connection is swallowed: runCi resolves, outcome unchanged', async () => {
    const { seams } = fakes();
    const { fetch, posts } = spyFetch(['throw']);
    const result = await runCi({
      config: CONFIG,
      repo: REPO,
      event: signedEvent(),
      secrets: { signingSecret: SIGNING_SECRET },
      seams: { ...seams, fetch },
      callbackUrl: CALLBACK_URL,
      now,
      sleep: noWait,
    });
    expect(posts).toHaveLength(2);
    expect(result.outcome).toBe('patched');
  });

  it('a 4xx (bad signature at the endpoint) is not retried and is not fatal', async () => {
    const { seams } = fakes();
    const { fetch, posts } = spyFetch([{ ok: false, status: 403 }]);
    const result = await runCi({
      config: CONFIG,
      repo: REPO,
      event: signedEvent(),
      secrets: { signingSecret: SIGNING_SECRET },
      seams: { ...seams, fetch },
      callbackUrl: CALLBACK_URL,
      now,
      sleep: noWait,
    });
    expect(posts).toHaveLength(1);
    expect(result.outcome).toBe('patched');
  });
});
