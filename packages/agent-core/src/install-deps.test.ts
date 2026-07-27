import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DependencyInstallError,
  formatInstallFailure,
  installDependencies,
  planInstall,
  yarnFlavorFromField,
  type InstallResult,
} from './install-deps.js';

const FAKE_PM = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'test',
  'fixtures',
  'fake-pm.mjs',
);

describe('planInstall', () => {
  it('npm: `ci` with a lockfile, `install` without', () => {
    expect(
      planInstall({ packageManager: 'npm', hasLockfile: true }).display,
    ).toBe('npm ci');
    expect(
      planInstall({ packageManager: 'npm', hasLockfile: false }).display,
    ).toBe('npm install');
  });

  it('pnpm: `--frozen-lockfile` with a lockfile, plain install without', () => {
    expect(
      planInstall({ packageManager: 'pnpm', hasLockfile: true }).display,
    ).toBe('pnpm install --frozen-lockfile');
    expect(
      planInstall({ packageManager: 'pnpm', hasLockfile: false }).display,
    ).toBe('pnpm install');
  });

  it('yarn: `--immutable` on berry, `--frozen-lockfile` on classic', () => {
    expect(
      planInstall({
        packageManager: 'yarn',
        hasLockfile: true,
        yarnFlavor: 'berry',
      }).display,
    ).toBe('yarn install --immutable');
    expect(
      planInstall({
        packageManager: 'yarn',
        hasLockfile: true,
        yarnFlavor: 'classic',
      }).display,
    ).toBe('yarn install --frozen-lockfile');
    // Classic is the default when the flavor is unknown.
    expect(
      planInstall({ packageManager: 'yarn', hasLockfile: true }).display,
    ).toBe('yarn install --frozen-lockfile');
    expect(
      planInstall({
        packageManager: 'yarn',
        hasLockfile: false,
        yarnFlavor: 'berry',
      }).display,
    ).toBe('yarn install');
  });

  it('bun: `bun install` either way', () => {
    expect(
      planInstall({ packageManager: 'bun', hasLockfile: true }).display,
    ).toBe('bun install');
    expect(
      planInstall({ packageManager: 'bun', hasLockfile: false }).display,
    ).toBe('bun install');
  });

  it('marks the reproducible form', () => {
    expect(
      planInstall({ packageManager: 'npm', hasLockfile: true }).reproducible,
    ).toBe(true);
    expect(
      planInstall({ packageManager: 'npm', hasLockfile: false }).reproducible,
    ).toBe(false);
  });
});

describe('yarnFlavorFromField', () => {
  it('reads the major from the packageManager field', () => {
    expect(yarnFlavorFromField('yarn@4.1.0')).toBe('berry');
    expect(yarnFlavorFromField('yarn@2.4.3')).toBe('berry');
    expect(yarnFlavorFromField('yarn@1.22.19')).toBe('classic');
    expect(yarnFlavorFromField(undefined)).toBe('classic');
    expect(yarnFlavorFromField('pnpm@10.0.0')).toBe('classic');
  });
});

describe('installDependencies', () => {
  let repoDir: string;
  let binDir: string;
  let capture: string;

  /** A `#!/bin/sh` shim that makes `name` resolve to the fake package manager. */
  async function shim(name: string): Promise<void> {
    const file = path.join(binDir, name);
    await writeFile(
      file,
      `#!/bin/sh\nexec "${process.execPath}" "${FAKE_PM}" "$@"\n`,
    );
    await chmod(file, 0o755);
  }

  /** PATH with the shim dir first, so the fake wins over any real binary. */
  function fakeEnv(mode: 'fail' | 'ok'): Record<string, string> {
    return {
      PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
      FAKE_PM_MODE: mode,
      FAKE_PM_CAPTURE: capture,
    };
  }

  async function invocations(): Promise<{ argv: string[]; cwd: string }[]> {
    const raw = await readFile(capture, 'utf8').catch(() => '');
    return raw
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as { argv: string[]; cwd: string });
  }

  beforeEach(async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'patchback-install-'));
    repoDir = path.join(base, 'repo');
    binDir = path.join(base, 'bin');
    capture = path.join(base, 'invocations.jsonl');
    await mkdir(repoDir, { recursive: true });
    await mkdir(binDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(path.dirname(repoDir), { recursive: true, force: true });
  });

  async function writePackageJson(
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    await writeFile(
      path.join(repoDir, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        private: true,
        scripts: { test: 'node -e "process.exit(0)"' },
        ...extra,
      }) + '\n',
    );
  }

  // --- skip conditions ----------------------------------------------------

  it('skips when install is disabled by config', async () => {
    await writePackageJson();
    await writeFile(path.join(repoDir, 'package-lock.json'), '{}');
    const result = await installDependencies(repoDir, {
      hasChecks: true,
      enabled: false,
      env: fakeEnv('ok'),
    });
    expect(result).toEqual({ status: 'skipped', reason: 'disabled' });
    expect(await invocations()).toEqual([]);
  });

  it('skips when no checks were detected', async () => {
    await writePackageJson();
    await writeFile(path.join(repoDir, 'package-lock.json'), '{}');
    const result = await installDependencies(repoDir, {
      hasChecks: false,
      env: fakeEnv('ok'),
    });
    expect(result).toEqual({ status: 'skipped', reason: 'no-checks' });
    expect(await invocations()).toEqual([]);
  });

  it('skips when the repo has no package.json', async () => {
    const result = await installDependencies(repoDir, {
      hasChecks: true,
      env: fakeEnv('ok'),
    });
    expect(result).toEqual({ status: 'skipped', reason: 'no-package-json' });
    expect(await invocations()).toEqual([]);
  });

  // --- detection ----------------------------------------------------------

  it('reuses lockfile-first detection: pnpm lockfile ⇒ frozen pnpm install', async () => {
    await shim('pnpm');
    await writePackageJson();
    await writeFile(
      path.join(repoDir, 'pnpm-lock.yaml'),
      'lockfileVersion: 9\n',
    );
    const result = await installDependencies(repoDir, {
      hasChecks: true,
      env: fakeEnv('ok'),
    });
    expect(result.status).toBe('installed');
    const calls = await invocations();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv).toEqual(['install', '--frozen-lockfile']);
    // Ran in the repo, not the caller's cwd (macOS resolves /var → /private/var).
    expect(calls[0]?.cwd.endsWith(path.join('repo'))).toBe(true);
  });

  it('falls back to the packageManager field when no lockfile is present', async () => {
    await shim('yarn');
    await writePackageJson({ packageManager: 'yarn@4.1.0' });
    const result = await installDependencies(repoDir, {
      hasChecks: true,
      env: fakeEnv('ok'),
    });
    expect(result.status).toBe('installed');
    // No yarn.lock ⇒ plain install even though this is a berry repo.
    expect((await invocations())[0]?.argv).toEqual(['install']);
  });

  it('detects yarn berry from .yarnrc.yml', async () => {
    await shim('yarn');
    await writePackageJson();
    await writeFile(path.join(repoDir, 'yarn.lock'), '# yarn lockfile v1\n');
    await writeFile(
      path.join(repoDir, '.yarnrc.yml'),
      'nodeLinker: node-modules\n',
    );
    await installDependencies(repoDir, { hasChecks: true, env: fakeEnv('ok') });
    expect((await invocations())[0]?.argv).toEqual(['install', '--immutable']);
  });

  it('honours an explicit packageManager override', async () => {
    await shim('npm');
    await writePackageJson();
    await writeFile(
      path.join(repoDir, 'pnpm-lock.yaml'),
      'lockfileVersion: 9\n',
    );
    await installDependencies(repoDir, {
      hasChecks: true,
      packageManager: 'npm',
      env: fakeEnv('ok'),
    });
    // npm was forced, and npm's own lockfile is absent ⇒ `npm install`.
    expect((await invocations())[0]?.argv).toEqual(['install']);
  });

  // --- failure reporting ---------------------------------------------------

  it('reports a non-zero install as an INSTALL failure, not a check failure', async () => {
    await shim('npm');
    await writePackageJson();
    await writeFile(path.join(repoDir, 'package-lock.json'), '{}');
    const result = await installDependencies(repoDir, {
      hasChecks: true,
      env: fakeEnv('fail'),
    });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') return;
    expect(result.plan.display).toBe('npm ci');
    expect(result.exitCode).toBe(1);
    expect(result.reason).toBe('exited with code 1');
    expect(result.outputTail).toContain('ERR! code EUSAGE');

    const message = formatInstallFailure(result);
    expect(message).toContain('dependency install failed (npm ci)');
    expect(message).toContain("the repo's checks could not run");
    expect(message).toContain('ERR! code EUSAGE');
    expect(message).not.toContain('target repo checks failed');

    const error = new DependencyInstallError(result);
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('DependencyInstallError');
    expect(error.message).toBe(message);
    expect(error.plan.display).toBe('npm ci');
  });

  it('reports a missing package manager as an install failure', async () => {
    await writePackageJson({ packageManager: 'bun@1.2.0' });
    const result = await installDependencies(repoDir, {
      hasChecks: true,
      // An empty PATH: the binary cannot be found at all.
      env: { PATH: binDir },
    });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') return;
    expect(result.plan.display).toBe('bun install');
    expect(formatInstallFailure(result)).toContain(
      'dependency install failed (bun install)',
    );
  });

  it('kills a hung install at the timeout and reports it', async () => {
    const file = path.join(binDir, 'npm');
    await writeFile(
      file,
      `#!/bin/sh\nexec "${process.execPath}" -e "setTimeout(() => {}, 120000)"\n`,
    );
    await chmod(file, 0o755);
    await writePackageJson();
    await writeFile(path.join(repoDir, 'package-lock.json'), '{}');
    const result = await installDependencies(repoDir, {
      hasChecks: true,
      timeoutMs: 2_000,
      env: { PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}` },
    });
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') return;
    expect(result.reason).toMatch(/timed out after 2000ms/);
  }, 30_000);

  // --- real npm, dependency-free fixture (offline) -------------------------

  it('really installs a dependency-free repo with `npm ci` and runs its scripts', async () => {
    await writeFile(
      path.join(repoDir, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        version: '1.0.0',
        private: true,
        scripts: {
          postinstall: `node -e "require('fs').writeFileSync('installed.txt','yes')"`,
          test: 'node -e "process.exit(0)"',
        },
      }) + '\n',
    );
    await writeFile(
      path.join(repoDir, 'package-lock.json'),
      JSON.stringify({ name: 'fixture', lockfileVersion: 3 }) + '\n',
    );
    const logged: string[] = [];
    const result: InstallResult = await installDependencies(repoDir, {
      hasChecks: true,
      timeoutMs: 120_000,
      log: (message) => logged.push(message),
    });
    expect(result.status).toBe('installed');
    if (result.status !== 'installed') return;
    expect(result.plan.display).toBe('npm ci');
    expect(logged.join('\n')).toContain('npm ci');
    // The lifecycle script ran — proof the install really executed.
    expect(await readFile(path.join(repoDir, 'installed.txt'), 'utf8')).toBe(
      'yes',
    );
  }, 120_000);
});
