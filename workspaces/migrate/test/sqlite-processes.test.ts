import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { testMatch } from '@leyyo/core/testing';
import type { MigratorReport } from './fixtures/file-migrator.ts';

const MIGRATOR = fileURLToPath(new URL('fixtures/file-migrator.ts', import.meta.url));
/** How long each step of a run holds the lock. */
const STEP_MS = 100;

let dir = '';
let file = '';

/** Migrates the file with several processes at once, each knowing the steps up to `steps`. */
async function migrate(processes: number, steps: number): Promise<MigratorReport[]> {
  const children: ChildProcess[] = Array.from({ length: processes }, () =>
    fork(MIGRATOR, [file, String(steps), String(STEP_MS)], {
      // The sources of the packages, as the tests themselves; the built ones with `--mode dist`.
      execArgv: [
        '--import',
        'tsx',
        ...(process.env['MODE'] === 'dist' ? [] : ['--conditions=@leyyo/sql-mono']),
      ],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    }),
  );
  await Promise.all(children.map((child) => once(child, 'message')));
  return Promise.all(
    children.map(async (child) => {
      const report = once(child, 'message');
      child.send('go');
      return ((await report) as [MigratorReport])[0];
    }),
  );
}

/** Checks that one process applied `versions` and the others found nothing left to run. */
function assertOneRan(reports: readonly MigratorReport[], versions: readonly number[]): void {
  testMatch.same(
    reports.map((r) => r.error),
    reports.map(() => undefined),
  );
  testMatch.same(
    reports.map((r) => r.applied).filter((a) => a.length > 0),
    [versions],
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'leyyo-migrate-processes-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('several processes that migrate one SQLite file', () => {
  test('[sql-t467] one applies the steps, the others wait and find nothing left, on a new file and once the history exists, in both journal modes', async () => {
    for (const mode of ['delete', 'wal']) {
      file = join(dir, `${mode}.db`);
      const db = new DatabaseSync(file);
      try {
        db.exec(`PRAGMA journal_mode = ${mode}`);
        assertOneRan(await migrate(4, 1), [1]);
        // The history is there now: a run reads it before it creates anything.
        assertOneRan(await migrate(4, 3), [2, 3]);
        assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leyyo_migrations').get()?.['n'], 3);
      } finally {
        db.close();
      }
    }
  }, 60_000);
});
