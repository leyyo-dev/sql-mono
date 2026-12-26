import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { config, Logger, packageAssets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { sqls, SqlUnavailableError, type SqlBase } from '@leyyo/sql';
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

  test('[sql-t521] SQL_MIGRATE_IS_ALL_OR_NOTHING is refused before the first step: MySQL commits each schema statement on its own', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-migrate-'));
    packageAssets.useAppDir(dir);
    try {
      config.load({
        sources: [
          testTool.source({ DEPLOY_ENV: 'test', SQL_MIGRATE_IS_ALL_OR_NOTHING: 'true' }, 'env'),
        ],
      });
      const db = await connection('main');
      await db.execute(`DROP TABLE IF EXISTS ${TABLE}`);
      await db.execute('DROP TABLE IF EXISTS leyyo_migrations');
      migrations.define({
        connection: 'main',
        version: 1,
        name: 'create',
        up: async (d) => {
          await d.execute(`CREATE TABLE ${TABLE} (id int)`);
        },
      });
      await assert.rejects(sqlMigrate.migrate(), (e: unknown) => {
        testMatch.like(e, {
          code: 'leyyo.sql.migrate.all-or-nothing-unsupported',
          params: { tech: 'mysql', connection: 'main' },
        });
        return true;
      });
      const { rows } = await db.execute(
        `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '${TABLE}'`,
      );
      assert.equal(Number(rows[0]?.['n']), 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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

  test('[sql-t480] a step that stops halfway keeps its mark, the next run warns, and a finished one leaves none', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-migrate-'));
    packageAssets.useAppDir(dir);
    onTestFinished(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test' }, 'env')] });
    const db = await connection('main');
    await db.execute(`DROP TABLE IF EXISTS ${TABLE}`);
    await db.execute('DROP TABLE IF EXISTS leyyo_migrations');
    const warn = vi.fn();
    const error = vi.fn();
    const levels = Logger.prototype as unknown as Record<'warn' | 'error', unknown>;
    vi.spyOn(levels, 'warn', 'get').mockReturnValue(warn);
    vi.spyOn(levels, 'error', 'get').mockReturnValue(error);
    onTestFinished(() => {
      vi.restoreAllMocks();
    });
    const has = (log: typeof warn, text: string): boolean =>
      log.mock.calls.some((c) => String(c[0]).includes(text));
    const file = join(dir, 'migrations/mysql/main/V001__create.sql');
    mkdirSync(dirname(file), { recursive: true });
    const kinds = async (): Promise<unknown[]> =>
      (await db.execute('SELECT kind FROM leyyo_migrations')).rows.map((r) => r['kind']);
    // The first statement fails: nothing is applied, so nothing is marked.
    writeFileSync(file, `ALTER TABLE ${TABLE} ADD a int; ALTER TABLE ${TABLE} ADD b int;`);
    await assert.rejects(sqlMigrate.migrate());
    testMatch.same(await kinds(), []);
    // The second one fails: the first stays.
    writeFileSync(file, `CREATE TABLE ${TABLE} (a int); ALTER TABLE ${TABLE} ADD a int;`);
    await assert.rejects(sqlMigrate.migrate());
    testMatch.same(await kinds(), ['migration-open']);
    assert.ok(has(error, 'stopped halfway'));
    // The history of the check has no such row.
    testMatch.same(
      (await sqlMigrate.check()).map((c) => c.unknown),
      [[]],
    );
    await db.execute(`DROP TABLE ${TABLE}`);
    writeFileSync(file, `CREATE TABLE ${TABLE} (a int); ALTER TABLE ${TABLE} ADD b int;`);
    await sqlMigrate.migrate();
    assert.ok(has(warn, 'cut short before'));
    testMatch.same(await kinds(), ['migration']);
  });

  test('[sql-t481] no step begins once the connection of the lock is gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-migrate-'));
    packageAssets.useAppDir(dir);
    onTestFinished(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test' }, 'env')] });
    const db = await connection('main');
    await db.execute('DROP TABLE IF EXISTS leyyo_migrations');
    const ran: number[] = [];
    migrations.define({
      connection: 'main',
      version: 1,
      name: 'cut',
      up: async (d) => {
        ran.push(1);
        const { rows } = await d.execute(
          "SELECT IS_USED_LOCK(CONCAT('leyyo_migrations.', DATABASE())) AS id",
        );
        await d.execute(`KILL ${String(Number(rows[0]?.['id']))}`);
      },
    });
    migrations.define({
      connection: 'main',
      version: 2,
      name: 'after',
      up: () => {
        ran.push(2);
        return Promise.resolve();
      },
    });
    await assert.rejects(sqlMigrate.migrate(), SqlUnavailableError);
    testMatch.same(ran, [1]);
    // The step that ran is recorded; the next run goes on from there.
    await sqlMigrate.migrate();
    testMatch.same(ran, [1, 2]);
  });
});
