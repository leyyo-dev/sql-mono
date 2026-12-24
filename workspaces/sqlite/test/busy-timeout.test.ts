import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { config } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { sqls, SqlTimeoutError } from '@leyyo/sql';
import { SQL_SQLITE_CONFIG, SqlSqlite } from '@leyyo/sql-sqlite';
import type { BusyReport } from './fixtures/busy-writer.ts';

const WRITER = fileURLToPath(new URL('fixtures/busy-writer.ts', import.meta.url));
/** How long the lock is held while the writers wait for it. */
const HELD_MS = 300;

let dir = '';
let file = '';

/** The busy timeout SQLite itself says the connection has. */
async function busyTimeoutOf(db: SqlSqlite): Promise<unknown> {
  await db.connect();
  const row = db.native.prepare('PRAGMA busy_timeout').get();
  await db.close();
  return row?.['timeout'];
}

/** Starts writers of the file, each a process of its own, ready to write. */
async function writers(count: number, busyTimeoutMs = ''): Promise<ChildProcess[]> {
  const children = Array.from({ length: count }, () =>
    fork(WRITER, [file, '1', busyTimeoutMs], {
      // The sources of the packages, as the tests themselves; the built ones with `--mode dist`.
      execArgv: [
        '--import',
        'tsx',
        ...(process.env['MODE'] === 'dist' ? [] : ['--conditions=@leyyo/sql-mono']),
      ],
    }),
  );
  await Promise.all(children.map((child) => once(child, 'message')));
  return children;
}

/** Lets the writers write; resolves once each is at its statement, with their reports to come. */
async function write(children: readonly ChildProcess[]): Promise<Promise<BusyReport>[]> {
  const trying = children.map((child) => once(child, 'message'));
  for (const child of children) {
    child.send('go');
  }
  const reports = children.map(async (child, index) => {
    await trying[index];
    const [report] = (await once(child, 'message')) as [BusyReport];
    return report;
  });
  await Promise.all(trying);
  return reports;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'leyyo-sqlite-busy-'));
  file = join(dir, 'app.db');
});

afterEach(async () => {
  await Promise.allSettled(sqls.list().map((db) => db.close()));
  sqls.$testReset();
  config.$testReset();
  rmSync(dir, { recursive: true, force: true });
});

describe('the busy timeout of a file', () => {
  test('[sql-t464] busyTimeoutMs is 5 s by default, also from the config; the option and SQL_SQLITE_BUSY_TIMEOUT_MS set it, 0 turns it off, timeout of .native(...) wins', async () => {
    const timeoutOf = (
      name: string,
      options: { busyTimeoutMs?: number },
      native = {},
    ): Promise<unknown> =>
      busyTimeoutOf(
        SqlSqlite.create(name)
          .configure({ file, ...options })
          .native(native)
          .attach(),
      );
    assert.equal(await timeoutOf('default', {}), 5000);
    assert.equal(await timeoutOf('given', { busyTimeoutMs: 250 }), 250);
    assert.equal(await timeoutOf('off', { busyTimeoutMs: 0 }), 0);
    assert.equal(await timeoutOf('native', { busyTimeoutMs: 250 }, { timeout: 40 }), 40);
    assert.equal(await timeoutOf('native-off', {}, { timeout: 0 }), 0);
    config.load({
      sources: [
        testTool.source(
          {
            SQL_SQLITE_FILE: file,
            SQL_SQLITE_SHORT_FILE: file,
            SQL_SQLITE_SHORT_BUSY_TIMEOUT_MS: '70',
          },
          'env',
        ),
      ],
    });
    const configured = (name?: string): Promise<unknown> =>
      busyTimeoutOf(SqlSqlite.create(name).configure(SQL_SQLITE_CONFIG).attach());
    assert.equal(await configured(), 5000);
    assert.equal(await configured('short'), 70);
    assert.throws(
      () => SqlSqlite.create('bad').configure({ file, busyTimeoutMs: -1 }).attach(),
      testMatch.error({ code: 'leyyo.sql.invalid-options' }),
    );
    // The refused setup would be reported again as one that was never attached.
    sqls.$testReset();
  });

  test('[sql-t465] several processes write one file: with 0 each fails while another holds the lock, by default each waits for it and writes', async () => {
    const holder = new DatabaseSync(file);
    try {
      holder.exec('CREATE TABLE jobs (id INTEGER PRIMARY KEY, pid INTEGER NOT NULL)');
      const [hasty, patient] = await Promise.all([writers(3, '0'), writers(3)]);

      holder.exec('BEGIN IMMEDIATE');
      const failed = await Promise.all(await write(hasty));
      testMatch.same(
        failed.map((r) => [r.written, r.locked]),
        [
          [0, 1],
          [0, 1],
          [0, 1],
        ],
      );

      const waiting = await write(patient);
      await sleep(HELD_MS);
      holder.exec('COMMIT');
      const done = await Promise.all(waiting);
      testMatch.same(
        done.map((r) => [r.written, r.locked]),
        [
          [1, 0],
          [1, 0],
          [1, 0],
        ],
      );
      // Each waited for the lock in its statement; the margin is the way of the message.
      assert.ok(
        done.every((r) => r.longestMs > HELD_MS / 2),
        JSON.stringify(done),
      );
      assert.equal(holder.prepare('SELECT COUNT(*) AS n FROM jobs').get()?.['n'], 3);
    } finally {
      holder.close();
    }
  }, 30_000);

  test('[sql-t466] the driver leaves the journal mode; a transaction that read before it writes fails at once whatever the timeout, and with WAL a reader never waits for a writer', async () => {
    const db = SqlSqlite.create().configure({ file }).attach();
    const other = SqlSqlite.create('other').configure({ file }).attach();
    await db.connect();
    await other.connect();
    testMatch.same((await db.execute('PRAGMA journal_mode')).rows, [{ journal_mode: 'delete' }]);
    await db.execute('CREATE TABLE jobs (id INTEGER PRIMARY KEY, pid INTEGER NOT NULL)');
    await db.execute('PRAGMA journal_mode = WAL');

    // Another connection holds the write lock.
    other.native.exec('BEGIN IMMEDIATE');
    other.native.exec('INSERT INTO jobs (pid) VALUES (1)');
    const startedAt = performance.now();
    // The reader sees the state before the open transaction and does not wait.
    testMatch.same((await db.execute('SELECT id FROM jobs')).rows, []);
    // SQLite never waits where the wait could be a deadlock: the read is part of the transaction.
    const upgrade = await testTool.rejectionOf(
      db.transaction(async (tx) => {
        await tx.execute('SELECT id FROM jobs');
        await tx.execute('INSERT INTO jobs (pid) VALUES (2)');
      }),
    );
    assert.ok(upgrade instanceof SqlTimeoutError);
    assert.ok(performance.now() - startedAt < 2500);
    other.native.exec('COMMIT');
    testMatch.same((await db.execute('SELECT pid FROM jobs')).rows, [{ pid: 1 }]);
  });
});
