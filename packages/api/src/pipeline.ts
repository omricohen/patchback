import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import type {
  AgentAdapter,
  AgentContext,
  GuardedTaskBrief,
} from '@patchback/agent-core';
import {
  checkoutNewBranch,
  cloneRepository,
  detectChecks,
  DependencyInstallError,
  executeWithRepair,
  installDependencies,
  listNewTopLevelDotDirs,
  runChecks as runDetectedChecks,
  withScratchDir,
  type ChangedFile,
  type ChecksReport,
} from '@patchback/agent-core';
import type { FileChange, GitHubClient } from '@patchback/github';
import type { Job } from '@patchback/types';

/**
 * The patch pipeline seam: everything between a guarded brief and an open PR.
 * Injectable so integration tests run a scripted fake; the default
 * implementation wires agent-core (scratch dir, adapter lifecycle,
 * check-runner) to @patchback/github (branch, commit, PR).
 *
 * Trust boundary: `run` accepts ONLY a {@link GuardedTaskBrief} — the branded
 * type constructible solely via `createBriefFromTriagedFeedback`, which
 * enforces eligible tier + patchable classification. A pipeline cannot be
 * invoked with outsider-derived instructions by construction.
 */
export type PatchPipelineResult =
  | {
      ok: true;
      branch: string;
      prNumber: number;
      prUrl: string;
      /**
       * Plain-language, non-technical summary of the change from the adapter's
       * `summarize()`, for the feedback submitter. Optional and absent-safe:
       * present only when the agent emitted one. Never fabricated.
       */
      userSummary?: string;
      /** 0 when checks passed first try, 1 when a repair attempt was made. */
      repairAttempts: number;
    }
  | { ok: false; error: string; repairAttempts: number };

export interface PatchPipeline {
  run(brief: GuardedTaskBrief, job: Job): Promise<PatchPipelineResult>;
}

/**
 * Bounded self-repair after failing checks. On by default; v0.2 allows exactly
 * one attempt (see `MAX_REPAIR_ATTEMPTS` in agent-core), and that cap is NOT
 * configurable upward here — repair can only be turned off.
 */
export interface RepairOptions {
  /** Default true. Set false to fail immediately on the first check failure. */
  enabled?: boolean;
}

/**
 * Dependency install in the scratch clone, before the target repo's checks
 * run. ON by default: a fresh clone has no `node_modules`, so without it a
 * real repo's own `lint`/`test` scripts cannot even start.
 *
 * The install runs at most ONCE per job (never again for the post-repair
 * re-check) and is skipped entirely when the repo has no package.json or no
 * detected checks.
 */
export interface InstallOptions {
  /** Default true. Set false when the runner pre-provisions dependencies. */
  enabled?: boolean;
  /** Install timeout in ms. Default 5 minutes (`DEFAULT_INSTALL_TIMEOUT_MS`). */
  timeoutMs?: number;
}

export interface DefaultPipelineOptions {
  adapter: AgentAdapter;
  githubClient: GitHubClient;
  /** Local path or URL `git clone` accepts — the target repo. */
  repoSource: string;
  /** Base branch PRs target. Defaults to the repository's default branch. */
  baseBranch?: string;
  /** Scratch base override for tests. Default `~/.patchback/jobs`. */
  scratchBaseDir?: string;
  /** Sink for operational warnings (e.g. dropped artifacts). Default console.warn. */
  log?: (message: string) => void;
  /** Bounded repair after failing checks. Default: enabled, one attempt. */
  repair?: RepairOptions;
  /** Dependency install before the checks. Default: enabled, 5-minute timeout. */
  install?: InstallOptions;
}

/** Working branch name for a job. */
export function patchBranchName(jobId: string): string {
  return `patchback/job-${jobId.replace(/[^A-Za-z0-9._-]/g, '-')}`;
}

/**
 * The default pipeline:
 *
 * scratch dir → clone target repo → new branch → adapter prepare/plan/execute
 * → install dependencies (once, only when there are checks to run) →
 * check-runner (target repo's own lint/typecheck/test) → read changed files
 * → createBranch + commitFiles (the agent leaves the tree dirty; committing is
 * ours) → openPullRequest (linking the issue).
 *
 * Failures return `{ ok: false, error }` with the human-useful message
 * preserved — the worker moves the job to `patch.failed` with it. The scratch
 * dir is ALWAYS deleted (withScratchDir), success or failure.
 */
export function createDefaultPatchPipeline(
  options: DefaultPipelineOptions,
): PatchPipeline {
  const { adapter, githubClient, repoSource, baseBranch, scratchBaseDir } =
    options;
  const log = options.log ?? ((message: string): void => console.warn(message));
  const repairEnabled = options.repair?.enabled ?? true;
  const installEnabled = options.install?.enabled ?? true;
  const installTimeoutMs = options.install?.timeoutMs;

  return {
    async run(brief: GuardedTaskBrief, job: Job): Promise<PatchPipelineResult> {
      const branch = patchBranchName(job.id);
      try {
        return await withScratchDir(
          job.id,
          async (dir) => {
            const workDir = path.join(dir, 'repo');
            // Clone the BASE branch, not the repo default: the agent must
            // read and edit the same code the PR will be diffed against.
            await cloneRepository(repoSource, workDir, baseBranch);
            await checkoutNewBranch(workDir, branch);

            const ctx: AgentContext = { jobId: job.id, brief, workDir };
            await adapter.prepare(ctx);
            await adapter.plan(ctx);

            // Execute, run the repo's checks, and — if they fail and repair is
            // enabled — run exactly one bounded repair invocation before
            // re-checking. The whole loop is internal to patch.running; the
            // diff ceiling is enforced cumulatively by the adapter's execute().
            // Dependencies are installed at most once per job, lazily on the
            // first check run: the clone has no `node_modules`, so without it
            // the repo's own scripts fail with "command not found". The repair
            // re-check reuses the same install (`installed` latches).
            let installed = false;
            const runChecks = async (): Promise<ChecksReport> => {
              const packageManager = ctx.conventions?.packageManager;
              const checks = detectChecks(ctx.conventions?.scripts ?? {});
              if (!installed) {
                installed = true;
                const result = await installDependencies(workDir, {
                  hasChecks: checks.length > 0,
                  enabled: installEnabled,
                  log,
                  ...(packageManager !== undefined ? { packageManager } : {}),
                  ...(installTimeoutMs !== undefined
                    ? { timeoutMs: installTimeoutMs }
                    : {}),
                });
                // An install failure is NOT a check failure: the checks never
                // ran. Throwing here fails the job with the installer's own
                // message (the outer catch turns it into `patch.failed`), so
                // no repair attempt is spent on a tree with no dependencies.
                if (result.status === 'failed') {
                  throw new DependencyInstallError(result);
                }
              }
              return runDetectedChecks(
                workDir,
                checks,
                packageManager !== undefined ? { packageManager } : undefined,
              );
            };
            const outcome = await executeWithRepair({
              adapter,
              ctx,
              runChecks,
              repairEnabled,
              log,
            });
            if (!outcome.ok) {
              return {
                ok: false as const,
                error: outcome.error ?? 'agent execution failed',
                repairAttempts: outcome.repairAttempts,
              };
            }
            const { repairAttempts } = outcome;

            // Privacy boundary, second layer (the adapter's diff sweep is
            // the first): never commit files under a top-level dot-directory
            // that appeared during the run but is not part of the base
            // commit — those are local tool artifacts (hook logs, plugin
            // caches) that can carry machine-local paths into a public PR.
            const artifactDirs = new Set(await listNewTopLevelDotDirs(workDir));
            const changedFiles = outcome.execution.changedFiles.filter(
              (file: ChangedFile) => {
                const [top] = file.path.split('/');
                if (top !== undefined && artifactDirs.has(top)) {
                  log(
                    `Refusing to commit "${file.path}": "${top}/" is a newly ` +
                      'created top-level dot-directory, not part of the ' +
                      'repository — treating it as a local tool artifact.',
                  );
                  return false;
                }
                return true;
              },
            );
            if (changedFiles.length === 0) {
              return {
                ok: false as const,
                error: 'agent changed no files',
                repairAttempts,
              };
            }
            const binary = changedFiles.find((file) => file.binary);
            if (binary !== undefined) {
              return {
                ok: false as const,
                error: `agent changed a binary file (${binary.path}); binary changes are not supported in v0.1`,
                repairAttempts,
              };
            }

            const files: FileChange[] = [];
            for (const changed of changedFiles) {
              const absolute = path.join(workDir, changed.path);
              if (await fileExists(absolute)) {
                files.push({
                  path: changed.path,
                  content: await readFile(absolute, 'utf8'),
                });
              } else {
                files.push({ path: changed.path, delete: true });
              }
            }

            const summary = await adapter.summarize(ctx);
            await githubClient.createBranch({
              branch,
              ...(baseBranch !== undefined ? { from: baseBranch } : {}),
            });
            await githubClient.commitFiles({
              branch,
              message: summary.title,
              files,
            });
            const body =
              job.issueNumber !== undefined
                ? `${summary.body}\n\nCloses #${job.issueNumber}`
                : summary.body;
            const pr = await githubClient.openPullRequest({
              title: summary.title,
              head: branch,
              body,
              ...(baseBranch !== undefined ? { base: baseBranch } : {}),
            });
            return {
              ok: true as const,
              branch,
              prNumber: pr.number,
              prUrl: pr.url,
              repairAttempts,
              ...(summary.userSummary !== undefined
                ? { userSummary: summary.userSummary }
                : {}),
            };
          },
          scratchBaseDir !== undefined
            ? { baseDir: scratchBaseDir }
            : undefined,
        );
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          repairAttempts: 0,
        };
      }
    },
  };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const stats = await stat(filePath);
    return stats.isFile();
  } catch {
    return false;
  }
}
