/**
 * Fake package manager for dependency-installer unit tests.
 *
 * Tests write a tiny `#!/bin/sh` shim named `npm` / `pnpm` / `yarn` into a temp
 * dir that execs this file, then put that dir FIRST on the child's PATH — so
 * `installDependencies` spawns its usual command name and gets this instead of
 * a real package manager. Nothing here touches the network.
 *
 * Environment:
 *   FAKE_PM_MODE      fail (default) | ok — exit 1 with registry-ish stderr,
 *                     or exit 0 after writing `node_modules/.fake-installed`
 *   FAKE_PM_CAPTURE   absolute path; `{ argv, cwd }` is appended as one JSON
 *                     line per invocation so tests can assert the exact command
 *                     and the number of installs
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';

const mode = process.env.FAKE_PM_MODE ?? 'fail';

if (process.env.FAKE_PM_CAPTURE) {
  appendFileSync(
    process.env.FAKE_PM_CAPTURE,
    JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }) + '\n',
  );
}

if (mode === 'ok') {
  mkdirSync('node_modules', { recursive: true });
  writeFileSync('node_modules/.fake-installed', 'ok\n');
  process.stdout.write('fake package manager: up to date\n');
  process.exit(0);
}

process.stderr.write(
  'fake package manager: ERR! code EUSAGE\n' +
    'fake package manager: ERR! `npm ci` can only install packages when your ' +
    'package.json and package-lock.json are in sync\n',
);
process.exit(1);
