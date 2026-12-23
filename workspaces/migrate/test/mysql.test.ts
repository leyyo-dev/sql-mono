import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config, packageAssets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { sqls, type SqlBase } from '@leyyo/sql';
import { migrations, sqlMigrate } from '@leyyo/sql-migrate';
import { SqlMysql } from '@leyyo/sql-mysql';
import { vitestKit } from '@leyyo/test/vitest';

// Runs when the keys of a MySQL server are set (`SQL_MYSQL_HOST`, ...; CONTRIBUTING).
const env = testTool.envOf('SQL_MYSQL');
const TABLE = `leyyo_migrate_${String(process.pid)}`;

/** An open connection to the server of the keys. */
async function connection(name: string): Promise<SqlBase> {
  const db = SqlMysql.create(name)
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

describe.skipIf(env['host'] === undefined)('MySQL', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-migrate',
    target: 'MySQL 8.4 (mysql:8.4)',
    kind: 'container',
  });
  afterEach(async () => {
    const db = sqls.find('main');
    await db?.execute(`DROP TABLE IF EXISTS ${TABLE}`);
    await db?.execute('DROP TABLE IF EXISTS leyyo_migrations');
    await Promise.allSettled(sqls.list().map((d) => d.close()));
    sqls.$testReset();
    migrations.$testReset();
    config.$testReset();
  });

  test('[sql-t416] the check reads the history without the lock; a missing one is empty and stays missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-migrate-'));
    packageAssets.useAppDir(dir);
    try {
      config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test' }, 'env')] });
      const db = await connection('main');
      await db.execute(`DROP TABLE IF EXISTS ${TABLE}`);
      await db.execute('DROP TABLE IF EXISTS leyyo_migrations');
      const define = (version: number): void => {
        migrations.define({
          connection: 'main',
          version,
          name: `step-${String(version)}`,
          up: async (d) => {
            await d.execute(
              version === 1
                ? `CREATE TABLE ${TABLE} (pod varchar(32) NOT NULL)`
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
      const exists = await db.execute(
        "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'leyyo_migrations'",
      );
      assert.equal(Number(exists.rows[0]?.['n']), 0);
      define(2);
      await sqlMigrate.migrate();
      // A pod of an older image: its code knows step 1 only.
      migrations.$testReset();
      define(1);
      testMatch.same(
        (await sqlMigrate.check()).map((c) => [c.tech, c.unknown.map((r) => r.version)]),
        [['mysql', [2]]],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
