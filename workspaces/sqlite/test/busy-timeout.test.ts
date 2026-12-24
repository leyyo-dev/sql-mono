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
async function writers(
  count: number,
  busyTimeoutMs = '',
  rounds = 1,
  work = 'insert',
): Promise<ChildProcess[]> {
  const children = Array.from({ length: count }, () =>
    fork(WRITER, [file, String(rounds), busyTimeoutMs, work], {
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
      testMatch.error({
        code: 'leyyo.sql.invalid-options',
        message:
          'The SQL setting busyTimeoutMs must be a whole number of milliseconds from 0 (never wait) to 2147483647',
      }),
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

  test('[sql-t466] the driver leaves the journal mode; a transaction takes the write lock when it starts, so processes that read before they write wait for each other and lose no update', async () => {
    const db = SqlSqlite.create().configure({ file }).attach();
    await db.connect();
    testMatch.same((await db.execute('PRAGMA journal_mode')).rows, [{ journal_mode: 'delete' }]);
    await db.execute('CREATE TABLE counter (n INTEGER NOT NULL)');
    await db.execute('INSERT INTO counter (n) VALUES (0)');
    for (const [index, mode] of ['delete', 'wal'].entries()) {
      await db.execute(`PRAGMA journal_mode = ${mode}`);
      // A long wait: what is checked is that nobody fails at once, not who is served in time.
      const reports = await Promise.all(await write(await writers(3, '20000', 10, 'count')));
      testMatch.same(
        reports.map((r) => [r.written, r.locked]),
        [
          [10, 0],
          [10, 0],
          [10, 0],
        ],
      );
      testMatch.same((await db.execute('SELECT n FROM counter')).rows, [{ n: 30 * (index + 1) }]);
    }
  }, 60_000);

  test('[sql-t468] while a connection of the process writes the file, a write of another one fails at once and names it instead of freezing the process; reads and read-only transactions run beside it', async () => {
    const db = SqlSqlite.create().configure({ file }).attach();
    const other = SqlSqlite.create('other').configure({ file }).attach();
    const reader = SqlSqlite.create('reader').configure({ file, isReadOnly: true }).attach();
    await db.connect();
    await db.execute('PRAGMA journal_mode = WAL');
    await db.execute('CREATE TABLE jobs (id INTEGER PRIMARY KEY)');
    await other.connect();
    await reader.connect();
    await other.execute('PRAGMA busy_timeout = 4000');
    const read = (from: SqlSqlite): Promise<number> =>
      from.transaction(async (tx) => (await tx.execute('SELECT id FROM jobs')).rows.length, {
        isReadOnly: true,
      });
    const startedAt = performance.now();

    await db.transaction(async (tx) => {
      await tx.execute('INSERT INTO jobs (id) VALUES (1)');
      const named = testMatch.error({
        code: 'leyyo.sql.sqlite.second-connection',
        params: { connection: 'other', writer: 'main' },
      });
      await assert.rejects(other.execute('INSERT INTO jobs (id) VALUES (2)'), named);
      await assert.rejects(
        other.transaction((t) => t.execute('SELECT id FROM jobs')),
        named,
      );
      // The state before the open transaction.
      assert.equal((await other.execute('SELECT id FROM jobs')).rows.length, 0);
      assert.equal(await read(other), 0);
      // A connection that only reads never takes the lock, whatever its transactions say.
      assert.equal(
        await reader.transaction(async (t) => (await t.execute('SELECT 1')).rows.length),
        1,
      );
    });
    assert.ok(performance.now() - startedAt < 2500);

    // The transaction ended: the file is free, and the connection waits as before.
    await other.execute('INSERT INTO jobs (id) VALUES (2)');
    assert.equal(await read(other), 2);
    testMatch.same((await other.execute('PRAGMA busy_timeout')).rows, [{ timeout: 4000 }]);
    // One that is rolled back frees it too.
    await assert.rejects(db.transaction(() => Promise.reject(new SqlTimeoutError('stop'))));
    await other.execute('INSERT INTO jobs (id) VALUES (3)');
    assert.equal(await read(reader), 3);
  });
});
