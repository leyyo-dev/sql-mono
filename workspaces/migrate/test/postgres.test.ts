import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config, packageAssets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { sqls, type SqlBase } from '@leyyo/sql';
import { migrations, sqlMigrate } from '@leyyo/sql-migrate';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { vitestKit } from '@leyyo/test/vitest';

// Runs when the keys of a PostgreSQL server are set (`SQL_POSTGRES_HOST`, ...; CONTRIBUTING).
const env = testTool.envOf('SQL_POSTGRES');
const TABLE = `leyyo_migrate_${String(process.pid)}`;

/** An open connection to the server of the keys, as a pod of its own would have. */
async function connection(name: string): Promise<SqlBase> {
  const db = SqlPostgres.create(name)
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

describe.skipIf(env['host'] === undefined)('PostgreSQL', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-migrate',
    target: 'PostgreSQL 16 (postgres:16-alpine)',
    kind: 'container',
  });
  afterEach(async () => {
    const db = sqls.find('pod-a');
    await db?.execute(`DROP TABLE IF EXISTS ${TABLE}`);
    await db?.execute('DROP TABLE IF EXISTS leyyo_migrations');
    await Promise.allSettled(sqls.list().map((d) => d.close()));
    sqls.$testReset();
    migrations.$testReset();
    config.$testReset();
  });

  test('[sql-t166] of two runs at once one applies the steps; the other waits and applies none', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-migrate-'));
    packageAssets.useAppDir(dir);
    try {
      config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test' }, 'env')] });
      const a = await connection('pod-a');
      await connection('pod-b');
      await a.execute(`DROP TABLE IF EXISTS ${TABLE}`);
      await a.execute('DROP TABLE IF EXISTS leyyo_migrations');
      for (const pod of ['pod-a', 'pod-b']) {
        migrations.define({
          connection: pod,
          version: 1,
          name: 'create',
          up: async (d) => {
            await d.execute(`CREATE TABLE ${TABLE} (pod text NOT NULL)`);
            // Holds the lock long enough for the other run to wait for it.
            await d.execute('SELECT pg_sleep(0.3)');
            await d.execute(`INSERT INTO ${TABLE} VALUES ($1)`, [pod]);
          },
        });
      }
      const reports = await Promise.all([
        sqlMigrate.migrate(['--postgres', 'pod-a']),
        sqlMigrate.migrate(['--postgres', 'pod-b']),
      ]);
      testMatch.same(reports.map((r) => r[0]?.applied.length).sort(), [0, 1]);
      assert.equal((await a.execute(`SELECT pod FROM ${TABLE}`)).rows.length, 1);
      testMatch.same((await a.execute('SELECT kind, version, name FROM leyyo_migrations')).rows, [
        { kind: 'migration', version: '1', name: 'create' },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('[sql-t415] the check reads the history without the lock; a missing one is empty and stays missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-migrate-'));
    packageAssets.useAppDir(dir);
    try {
      config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test' }, 'env')] });
      const a = await connection('pod-a');
      await a.execute(`DROP TABLE IF EXISTS ${TABLE}`);
      await a.execute('DROP TABLE IF EXISTS leyyo_migrations');
      const define = (version: number): void => {
        migrations.define({
          connection: 'pod-a',
          version,
          name: `step-${String(version)}`,
          up: async (d) => {
            await d.execute(
              version === 1
                ? `CREATE TABLE ${TABLE} (pod text NOT NULL)`
                : `ALTER TABLE ${TABLE} ADD COLUMN step${String(version)} integer`,
            );
          },
        });
      };
      define(1);
      testMatch.same(
        (await sqlMigrate.check()).map((c) => c.unknown),
        [[]],
      );
      const exists = await a.execute(
        "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_name = 'leyyo_migrations'",
      );
      assert.equal(Number(exists.rows[0]?.['n']), 0);
      define(2);
      await sqlMigrate.migrate(['--postgres', 'pod-a']);
      // A pod of an older image: its code knows step 1 only.
      migrations.$testReset();
      define(1);
      testMatch.same(
        (await sqlMigrate.check()).map((c) => [c.tech, c.unknown.map((r) => r.version)]),
        [['postgres', [2]]],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
