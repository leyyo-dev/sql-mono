import { afterEach, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config, packageAssets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { sqls, type SqlBase } from '@leyyo/sql';
import { migrations, sqlMigrate } from '@leyyo/sql-migrate';
import { SqlOracle } from '@leyyo/sql-oracle';
import { vitestKit } from '@leyyo/test/vitest';

// Runs when the keys of an Oracle server are set (`SQL_ORACLE_HOST`, ...; CONTRIBUTING).
const env = testTool.envOf('SQL_ORACLE');
const TABLE = `leyyo_migrate_${String(process.pid)}`;

/** An open connection to the server of the keys. */
async function connection(name: string): Promise<SqlBase> {
  const db = SqlOracle.create(name)
    .configure({
      host: env['host'] ?? '',
      database: env['database'] ?? '',
      user: env['user'] ?? '',
      ...(env['port'] === undefined ? {} : { port: Number(env['port']) }),
      ...(env['password'] === undefined ? {} : { password: env['password'] }),
    })
    .attach();
  await db.connect();
  return db;
}

/** The versions in the history, as another connection sees them: the committed ones. */
async function versionsOf(db: SqlBase): Promise<unknown[]> {
  const { rows } = await db.execute(
    'SELECT version AS "version" FROM leyyo_migrations ORDER BY version',
  );
  return rows.map((r) => Number(r['version']));
}

async function clean(db: SqlBase): Promise<void> {
  for (const table of [TABLE, 'leyyo_migrations', 'leyyo_migrations_lock']) {
    await db.execute(`DROP TABLE IF EXISTS ${table} PURGE`);
  }
}

describe.skipIf(env['host'] === undefined)('Oracle', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-migrate',
    target: 'Oracle Database 23ai Free (gvenzl/oracle-free)',
    kind: 'container',
  });
  afterEach(async () => {
    const db = sqls.find('pod-a');
    if (db !== undefined) {
      await clean(db);
    }
    await Promise.allSettled(sqls.list().map((d) => d.close()));
    sqls.$testReset();
    migrations.$testReset();
    config.$testReset();
  });

  test('[sql-t482] the row of a step is committed with the step, so a process that dies later loses none', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-migrate-'));
    packageAssets.useAppDir(dir);
    onTestFinished(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test' }, 'env')] });
    const a = await connection('pod-a');
    const b = await connection('pod-b');
    await clean(a);
    let seen: unknown[] = [];
    for (const pod of ['pod-a', 'pod-b']) {
      migrations.define({
        connection: pod,
        version: 1,
        name: 'create',
        up: async (d) => {
          await d.execute(`CREATE TABLE ${TABLE} (pod varchar2(16) NOT NULL)`);
        },
      });
      migrations.define({
        connection: pod,
        version: 2,
        name: 'look',
        up: async () => {
          seen = await versionsOf(b);
          // Holds the lock long enough for the other run to wait for it.
          await new Promise((resolve) => setTimeout(resolve, 300));
        },
      });
    }
    const reports = await Promise.all([
      sqlMigrate.migrate(['--oracle', 'pod-a']),
      sqlMigrate.migrate(['--oracle', 'pod-b']),
    ]);
    testMatch.same(reports.map((r) => r[0]?.applied.length).sort(), [0, 2]);
    testMatch.same(seen, [1]);
    testMatch.same(await versionsOf(a), [1, 2]);
    assert.equal((await a.execute(`SELECT pod FROM ${TABLE}`)).rows.length, 0);
  });

  test('[sql-t488] a run waits for a pod of the earlier version, which locks the history itself', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-migrate-'));
    packageAssets.useAppDir(dir);
    onTestFinished(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test' }, 'env')] });
    const db = await connection('pod-a');
    await clean(db);
    let runs = 0;
    migrations.define({
      connection: 'pod-a',
      version: 1,
      name: 'count',
      up: () => {
        runs += 1;
        return Promise.resolve();
      },
    });
    await sqlMigrate.migrate(['--oracle', 'pod-a']);
    assert.equal(runs, 1);
    // The row of the step goes, and the earlier pod writes it in its open transaction.
    await db.execute(`CREATE TABLE ${TABLE} AS SELECT * FROM leyyo_migrations`);
    await db.execute('DELETE FROM leyyo_migrations');
    const earlier = Promise.withResolvers<undefined>();
    const running = db.transaction(async (tx) => {
      await tx.execute('LOCK TABLE leyyo_migrations IN EXCLUSIVE MODE');
      await tx.execute(`INSERT INTO leyyo_migrations SELECT * FROM ${TABLE}`);
      earlier.resolve(undefined);
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    await earlier.promise;
    await sqlMigrate.migrate(['--oracle', 'pod-a']);
    await running;
    assert.equal(runs, 1);
  });
});
