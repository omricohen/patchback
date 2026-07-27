import { stat } from 'node:fs/promises';
import path from 'node:path';

import { runProcess } from './process.js';
import { detectPackageManager, type PackageManager } from './repo-reader.js';

/**
 * Dependency install for a scratch clone — the step that makes the
 * check-runner's `npm run lint` / `npm run test` mean anything.
 *
 * A fresh `git clone` has no `node_modules`, so a real repo's own scripts die
 * with `sh: next: command not found` before they can judge the agent's change.
 * We therefore install ONCE per job, right before the first check run, using
 * the package manager the repo-reader already detected (lockfile first) and the
 * reproducible/lockfile-respecting form of that manager's install command.
 *
 * Deliberately skipped when there is nothing to gain: no package.json, no
 * detected checks, or install disabled by config. An install is minutes of job
 * latency — never spend it on a repo whose checks we are not going to run.
 *
 * SECURITY: an install executes the TARGET repo's lifecycle scripts
 * (`preinstall`/`install`/`postinstall`, plus its dependencies'). That is the
 * same unsandboxed-execution surface the check-runner already has (see
 * `.claude/OPEN_ISSUES.md`), widened to code that arrives from the registry
 * rather than from the repo — worth sandboxing eventually, documented here so
 * nobody assumes install is inert.
 */

/** Yarn classic (`--frozen-lockfile`) vs Yarn 2+/berry (`--immutable`). */
export type YarnFlavor = 'classic' | 'berry';

export interface InstallPlan {
  packageManager: PackageManager;
  /** Binary to spawn, e.g. `npm`. */
  command: string;
  args: string[];
  /** The command as a human reads it, e.g. `npm ci`. */
  display: string;
  /** True when a lockfile selected the reproducible form. */
  reproducible: boolean;
}

export interface InstallCommandInput {
  packageManager: PackageManager;
  /** Whether the manager's own lockfile is present in the repo root. */
  hasLockfile: boolean;
  /** Only consulted for yarn. Default `classic`. */
  yarnFlavor?: YarnFlavor;
}

/**
 * Pure command selection: reproducible form when a lockfile is present, plain
 * install otherwise. Kept separate from the spawn so it is exhaustively
 * unit-testable.
 */
export function planInstall(input: InstallCommandInput): InstallPlan {
  const { packageManager, hasLockfile } = input;
  const args = ((): string[] => {
    switch (packageManager) {
      case 'npm':
        return hasLockfile ? ['ci'] : ['install'];
      case 'pnpm':
        return hasLockfile ? ['install', '--frozen-lockfile'] : ['install'];
      case 'yarn':
        if (!hasLockfile) return ['install'];
        return input.yarnFlavor === 'berry'
          ? ['install', '--immutable']
          : ['install', '--frozen-lockfile'];
      case 'bun':
        // `bun install` already honours bun.lock(b) and writes no lockfile
        // churn for an up-to-date tree, so there is no separate CI form.
        return ['install'];
    }
  })();
  return {
    packageManager,
    command: packageManager,
    args,
    display: `${packageManager} ${args.join(' ')}`,
    reproducible: hasLockfile,
  };
}

/** Why an install did not run. */
export type InstallSkipReason = 'disabled' | 'no-package-json' | 'no-checks';

export type InstallResult =
  | { status: 'skipped'; reason: InstallSkipReason }
  | {
      status: 'installed';
      plan: InstallPlan;
      durationMs: number;
      outputTail: string;
    }
  | {
      status: 'failed';
      plan: InstallPlan;
      durationMs: number;
      outputTail: string;
      /** null when killed (e.g. timeout) or never spawned. */
      exitCode: number | null;
      /** One-line reason, e.g. `exited with code 1`. */
      reason: string;
    };

export interface InstallDependenciesOptions {
  /**
   * Whether the check-runner detected anything to run. REQUIRED and
   * load-bearing: with no checks there is nothing an install could enable, so
   * we skip it rather than burn minutes.
   */
  hasChecks: boolean;
  /** Default true. */
  enabled?: boolean;
  /** Skips detection when the caller already read the repo's conventions. */
  packageManager?: PackageManager;
  /** Default 5 minutes — real installs are slow. */
  timeoutMs?: number;
  /** Max characters of combined output kept. Default 4000. */
  outputTailChars?: number;
  /** Extra environment for the install process. */
  env?: Record<string, string>;
  /** Operational log sink. Default: silent. */
  log?: (message: string) => void;
}

export const DEFAULT_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_TAIL_CHARS = 4000;

function tail(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return `… [output truncated]\n${text.slice(-cap)}`;
}

/** Lockfile that belongs to each manager, for the reproducible-form decision. */
const LOCKFILES_BY_MANAGER: Readonly<
  Record<PackageManager, readonly string[]>
> = {
  npm: ['package-lock.json'],
  pnpm: ['pnpm-lock.yaml'],
  yarn: ['yarn.lock'],
  bun: ['bun.lockb', 'bun.lock'],
};

async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Yarn 2+ ("berry") uses `--immutable`; classic uses `--frozen-lockfile`.
 * Detected from `.yarnrc.yml` (berry-only config file) or the package.json
 * `packageManager` major.
 */
export function yarnFlavorFromField(field: string | undefined): YarnFlavor {
  const version = field?.startsWith('yarn@') ? field.slice('yarn@'.length) : '';
  const major = Number.parseInt(version.replace(/^\D*/, ''), 10);
  return Number.isFinite(major) && major >= 2 ? 'berry' : 'classic';
}

async function detectYarnFlavor(
  repoDir: string,
  field: string | undefined,
): Promise<YarnFlavor> {
  for (const candidate of ['.yarnrc.yml', '.yarnrc.yaml']) {
    if (await exists(path.join(repoDir, candidate))) return 'berry';
  }
  return yarnFlavorFromField(field);
}

/**
 * Install the target repo's dependencies in `repoDir` so its own checks can
 * run. Never throws: a failed install is data (`status: 'failed'`) so the
 * caller can report it as an INSTALL failure rather than a check failure.
 */
export async function installDependencies(
  repoDir: string,
  options: InstallDependenciesOptions,
): Promise<InstallResult> {
  if (options.enabled === false) {
    return { status: 'skipped', reason: 'disabled' };
  }
  if (!options.hasChecks) {
    return { status: 'skipped', reason: 'no-checks' };
  }

  const detection = await detectPackageManager(repoDir);
  if (!detection.hasPackageJson) {
    return { status: 'skipped', reason: 'no-package-json' };
  }

  const packageManager = options.packageManager ?? detection.packageManager;
  const hasLockfile = (
    await Promise.all(
      LOCKFILES_BY_MANAGER[packageManager].map((name) =>
        exists(path.join(repoDir, name)),
      ),
    )
  ).some(Boolean);
  const plan = planInstall({
    packageManager,
    hasLockfile,
    ...(packageManager === 'yarn'
      ? {
          yarnFlavor: await detectYarnFlavor(
            repoDir,
            detection.packageManagerField,
          ),
        }
      : {}),
  });

  const timeoutMs = options.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;
  const tailChars = options.outputTailChars ?? DEFAULT_TAIL_CHARS;
  options.log?.(
    `Installing dependencies with \`${plan.display}\` so the target repo's ` +
      'checks can run.',
  );

  const startedAt = Date.now();
  const outcome = await runProcess(plan.command, plan.args, {
    cwd: repoDir,
    timeoutMs,
    ...(options.env !== undefined ? { env: options.env } : {}),
  });
  const durationMs = Date.now() - startedAt;
  const outputTail = tail(outcome.combined, tailChars);

  if (!outcome.timedOut && outcome.spawnError === undefined) {
    if (outcome.exitCode === 0) {
      return { status: 'installed', plan, durationMs, outputTail };
    }
  }

  const reason = outcome.timedOut
    ? `timed out after ${timeoutMs}ms`
    : outcome.spawnError !== undefined
      ? `could not be spawned: ${outcome.spawnError}`
      : `exited with code ${String(outcome.exitCode)}`;

  return {
    status: 'failed',
    plan,
    durationMs,
    outputTail,
    exitCode: outcome.exitCode,
    reason,
  };
}

/**
 * The failure message for a failed install. Shaped so an operator (and
 * `explainPatchFailure` in the CLI) can tell an INSTALL failure from a CHECK
 * failure at a glance: it names the install command and never says "checks
 * failed" — the checks never got to run.
 */
export function formatInstallFailure(
  result: Extract<InstallResult, { status: 'failed' }>,
): string {
  return [
    `dependency install failed (${result.plan.display}) — the repo's checks ` +
      `could not run: ${result.reason}.`,
    '',
    `Install output (${result.plan.display}):`,
    result.outputTail.trim(),
  ].join('\n');
}

/**
 * Thrown by the pipeline when the pre-check install fails, so the job's error
 * is unmistakably an install failure. Carries the plan for callers that want
 * structure instead of the message.
 */
export class DependencyInstallError extends Error {
  readonly plan: InstallPlan;
  readonly outputTail: string;
  readonly exitCode: number | null;

  constructor(result: Extract<InstallResult, { status: 'failed' }>) {
    super(formatInstallFailure(result));
    this.name = 'DependencyInstallError';
    this.plan = result.plan;
    this.outputTail = result.outputTail;
    this.exitCode = result.exitCode;
  }
}
