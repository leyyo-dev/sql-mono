import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { config, packageAssets } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { SqlDeadlockError, sqls, type SqlBase } from '@leyyo/sql';
import { migrations, sqlMigrate } from '@leyyo/sql-migrate';
import { SqlFirebird } from '@leyyo/sql-firebird';
import { vitestKit } from '@leyyo/test/vitest';

// Runs when the keys of a Firebird server are set (`SQL_FIREBIRD_HOST`, ...; CONTRIBUTING).
const env = testTool.envOf('SQL_FIREBIRD');
const TABLE = `leyyo_migrate_${String(process.pid)}`;

let appDir = '';

/** An open connection to the server of the keys, as a pod of its own would have. */
async function connection(name: string): Promise<SqlBase> {
  const db = SqlFirebird.create(name)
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

/** Drops a table when it exists (Firebird 5 has no `DROP TABLE IF EXISTS`). */
async function drop(db: SqlBase, table: string): Promise<void> {
  await db.execute(
    `EXECUTE BLOCK AS BEGIN IF (EXISTS (SELECT 1 FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = UPPER('${table}'))) THEN EXECUTE STATEMENT 'DROP TABLE ${table}'; END`,
  );
}

describe.skipIf(env['host'] === undefined)('Firebird', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-migrate',
    target: 'Firebird 5 (firebirdsql/firebird:5)',
    kind: 'container',
  });
  beforeEach(() => {
    appDir = mkdtempSync(join(tmpdir(), 'leyyo-migrate-'));
    packageAssets.useAppDir(appDir);
    config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test' }, 'env')] });
  });

  afterEach(async () => {
    const db = sqls.find('pod-a');
    if (db !== undefined) {
      await drop(db, TABLE);
      await drop(db, 'leyyo_migrations');
    }
    await Promise.allSettled(sqls.list().map((d) => d.close()));
    sqls.$testReset();
    migrations.$testReset();
    config.$testReset();
    rmSync(appDir, { recursive: true, force: true });
  });

  test('[sql-t407] of two runs at once one applies the steps; the other waits and applies none', async () => {
    const a = await connection('pod-a');
    await connection('pod-b');
    await drop(a, TABLE);
    await drop(a, 'leyyo_migrations');
    for (const pod of ['pod-a', 'pod-b']) {
      migrations.define({
        connection: pod,
        version: 1,
        name: 'create',
        up: async (d) => {
          await d.execute(`CREATE TABLE ${TABLE} (pod varchar(16) NOT NULL)`);
          // Holds the lock long enough for the other run to wait for it.
          await new Promise((resolve) => setTimeout(resolve, 300));
          await d.execute(`INSERT INTO ${TABLE} VALUES (?)`, [pod]);
        },
      });
    }
    const reports = await Promise.all([
      sqlMigrate.migrate(['--firebird', 'pod-a']),
      sqlMigrate.migrate(['--firebird', 'pod-b']),
    ]);
    testMatch.same(reports.map((r) => r[0]?.applied.length).sort(), [0, 1]);
    assert.equal((await a.execute(`SELECT pod FROM ${TABLE}`)).rows.length, 1);
    const { rows } = await a.execute('SELECT kind, version, name FROM leyyo_migrations');
    testMatch.same(
      rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase(), v]))),
      [{ kind: 'migration', version: 1, name: 'create' }],
    );
  });

  test('[sql-t493] a lock that conflicts with the other run is taken again before any step', async () => {
    const a = await connection('pod-a');
    await drop(a, TABLE);
    await drop(a, 'leyyo_migrations');
    migrations.define({
      connection: 'pod-a',
      version: 1,
      name: 'create',
      up: async (d) => {
        await d.execute(`CREATE TABLE ${TABLE} (pod varchar(16) NOT NULL)`);
      },
    });
    const transaction = vi.spyOn(a, 'transaction');
    transaction.mockRejectedValueOnce(new SqlDeadlockError({ connection: 'pod-a' }));
    const report = await sqlMigrate.migrate(['--firebird', 'pod-a']);
    assert.equal(report[0]?.applied.length, 1);
    assert.ok(transaction.mock.calls.length > 1);
  });

  test('[sql-t408] a SQL file with a trigger and its declarations runs, and a second run finds it applied', async () => {
    const a = await connection('pod-a');
    await drop(a, TABLE);
    await drop(a, 'leyyo_migrations');
    const path = join(appDir, `migrations/firebird/pod-a/V001__create.sql`);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      [
        `CREATE TABLE ${TABLE} (id integer NOT NULL PRIMARY KEY, note varchar(32));`,
        `CREATE TRIGGER ${TABLE}_bi FOR ${TABLE} BEFORE INSERT AS`,
        `  DECLARE VARIABLE fill varchar(32) = 'filled; by trigger';`,
        `BEGIN`,
        `  IF (NEW.note IS NULL) THEN NEW.note = fill;`,
        `END;`,
        `INSERT INTO ${TABLE} (id) VALUES (1);`,
      ].join('\n'),
    );
    const first = await sqlMigrate.migrate(['--firebird', 'pod-a']);
    assert.equal(first[0]?.applied.length, 1);
    const { rows } = await a.execute(`SELECT note FROM ${TABLE}`);
    assert.equal(rows[0]?.['NOTE'], 'filled; by trigger');
    const second = await sqlMigrate.migrate(['--firebird', 'pod-a']);
    assert.equal(second[0]?.applied.length, 0);
  });

  test('[sql-t417] the check reads the history without the lock: empty while it is missing, the steps the code lacks after a run', async () => {
    const a = await connection('pod-a');
    await drop(a, TABLE);
    await drop(a, 'leyyo_migrations');
    const define = (version: number): void => {
      migrations.define({
        connection: 'pod-a',
        version,
        name: `step-${String(version)}`,
        up: async (d) => {
          await d.execute(
            version === 1
              ? `CREATE TABLE ${TABLE} (pod varchar(16) NOT NULL)`
              : `ALTER TABLE ${TABLE} ADD step${String(version)} integer`,
          );
        },
      });
    };
    define(1);
    testMatch.same(
      (await sqlMigrate.check()).map((c) => c.unknown),
      [[]],
    );
    define(2);
    await sqlMigrate.migrate(['--firebird', 'pod-a']);
    migrations.$testReset();
    define(1);
    testMatch.same(
      (await sqlMigrate.check()).map((c) => [c.tech, c.unknown.map((r) => r.version)]),
      [['firebird', [2]]],
    );
  });
});
