import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  config,
  Injectable,
  OnBootstrap,
  packageAssets,
  tasks,
  type DeveloperError,
  Logger,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { SqlHost, sqls, type SqlBase } from '@leyyo/sql';
import { migrations, seeds, SqlMigrateHost, sqlMigrate, SqlSeedHost } from '@leyyo/sql-migrate';
import { SqlSqlite } from '@leyyo/sql-sqlite';
import { sqlSplitter } from '../src/splitter.ts';

const FILE = { file: ':memory:' };

let appDir = '';

/** Writes a file into the application's assets of the test. */
function write(path: string, text: string): void {
  const full = join(appDir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
}

/** The history of a connection, by kind and version. */
async function historyOf(db: SqlBase): Promise<Record<string, unknown>[]> {
  const { rows } = await db.execute(
    'SELECT kind, version, name, checksum, duration_ms FROM leyyo_migrations ORDER BY kind, version',
  );
  return rows;
}

/** The names of the tables of a SQLite connection. */
async function tablesOf(db: SqlBase): Promise<string[]> {
  const { rows } = await db.execute<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'leyyo_migrations' ORDER BY name",
  );
  return rows.map((r) => r.name);
}

/** An open SQLite connection in memory. */
async function sqlite(name?: string): Promise<SqlBase> {
  const db = SqlSqlite.create(name).configure(FILE).attach();
  await db.connect();
  return db;
}

/** Loads the config with these environment variables. */
function load(env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source({ DEPLOY_ENV: 'test', ...env }, 'env')] });
}

/** A logger that records the lines of the package. */
function recordLogs(): { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } {
  const info = vi.fn();
  const warn = vi.fn();
  vi.spyOn(Logger.prototype as unknown as Record<'info', unknown>, 'info', 'get').mockReturnValue(
    info,
  );
  vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
    warn,
  );
  return { info, warn };
}

beforeEach(() => {
  appDir = mkdtempSync(join(tmpdir(), 'leyyo-migrate-'));
  packageAssets.useAppDir(appDir);
  load();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.allSettled(sqls.list().map((d) => d.close()));
  sqls.$testReset();
  migrations.$testReset();
  seeds.$testReset();
  config.$testReset();
  tasks.$testReset();
  rmSync(appDir, { recursive: true, force: true });
});

describe('[2.1] migrations', () => {
  test('[2.1.1] SQL files and steps in code run in one order, by version, and are recorded', async () => {
    const db = await sqlite();
    const v1 =
      "CREATE TABLE orders (id integer PRIMARY KEY, note text);\nINSERT INTO orders VALUES (1, 'a;b');\n";
    write('migrations/sqlite/main/V001__create_orders.sql', v1);
    write(
      'migrations/sqlite/main/V003__add_total.sql',
      'ALTER TABLE orders ADD COLUMN total integer;',
    );
    write('migrations/sqlite/main/readme.txt', 'not a step');
    write('migrations/sqlite/other/V001__elsewhere.sql', 'CREATE TABLE elsewhere (id integer);');
    const seen: string[] = [];
    migrations.define({
      connection: 'main',
      version: 2,
      name: 'fill-notes',
      up: async (d) => {
        seen.push((await tablesOf(d)).join(','));
        await d.execute("UPDATE orders SET note = 'filled'");
      },
    });
    const logs = recordLogs();
    const [report] = await sqlMigrate.migrate();
    assert.equal(seen[0], 'orders');
    testMatch.same(
      report?.applied.map((a) => [a.version, a.name]),
      [
        [1, 'create_orders'],
        [2, 'fill-notes'],
        [3, 'add_total'],
      ],
    );
    testMatch.same((await db.execute('SELECT id, note, total FROM orders')).rows, [
      { id: 1, note: 'filled', total: null },
    ]);
    const history = await historyOf(db);
    testMatch.same(
      history.map((r) => [r['kind'], r['version'], r['name'], r['checksum']]),
      [
        ['migration', 1, 'create_orders', createHash('sha256').update(v1).digest('hex')],
        ['migration', 2, 'fill-notes', null],
        [
          'migration',
          3,
          'add_total',
          createHash('sha256').update('ALTER TABLE orders ADD COLUMN total integer;').digest('hex'),
        ],
      ],
    );
    assert.equal(
      history.every((r) => typeof r['duration_ms'] === 'number'),
      true,
    );
    assert.equal(logs.info.mock.calls.length, 3);
    testMatch.like(logs.info.mock.calls[0], [
      'Step applied',
      { connection: 'main', kind: 'migration', version: 1, name: 'create_orders' },
    ]);
  });

  test('[2.1.2] a second run applies nothing', async () => {
    await sqlite();
    write('migrations/sqlite/main/V1__one.sql', 'CREATE TABLE one (id integer);');
    let runs = 0;
    migrations.define({
      connection: 'main',
      version: 2,
      name: 'two',
      up: () => {
        runs += 1;
        return Promise.resolve();
      },
    });
    await sqlMigrate.migrate();
    const [again] = await sqlMigrate.migrate();
    testMatch.same(again?.applied, []);
    assert.equal(runs, 1);
  });

  test('[2.1.3] a SQL file changed after it ran fails the run, which applies nothing', async () => {
    const db = await sqlite();
    write('migrations/sqlite/main/V1__one.sql', 'CREATE TABLE one (id integer);');
    await sqlMigrate.migrate();
    write('migrations/sqlite/main/V1__one.sql', 'CREATE TABLE one (id integer, name text);');
    write('migrations/sqlite/main/V2__two.sql', 'CREATE TABLE two (id integer);');
    const error = (await testTool.rejectionOf(sqlMigrate.migrate())) as DeveloperError;
    assert.equal(error.code, 'leyyo.sql.migrate.changed-checksum');
    assert.equal(error.params['version'], 1);
    testMatch.same(await tablesOf(db), ['one']);
  });

  test('[2.1.4] a step in the history that no longer exists is a warning', async () => {
    await sqlite();
    write('migrations/sqlite/main/V1__one.sql', 'CREATE TABLE one (id integer);');
    await sqlMigrate.migrate();
    rmSync(join(appDir, 'migrations/sqlite/main/V1__one.sql'));
    write('migrations/sqlite/main/V2__two.sql', 'CREATE TABLE two (id integer);');
    const logs = recordLogs();
    const [report] = await sqlMigrate.migrate();
    testMatch.same(
      report?.applied.map((a) => a.version),
      [2],
    );
    testMatch.like(logs.warn.mock.calls, [
      [
        'An applied step no longer exists',
        { connection: 'main', kind: 'migration', version: 1, name: 'one' },
      ],
    ]);
  });

  test('[2.1.5] a version given twice is a developer error', async () => {
    await sqlite();
    write('migrations/sqlite/main/V1__one.sql', 'CREATE TABLE one (id integer);');
    migrations.define({
      connection: 'main',
      version: 1,
      name: 'also-one',
      up: () => Promise.resolve(),
    });
    assert.equal(
      await testTool.rejectionCodeOf(sqlMigrate.migrate()),
      'leyyo.sql.migrate.duplicate-version',
    );
  });

  test('[2.1.6] a failing step is not recorded and its DDL is rolled back; the steps before it stay', async () => {
    const db = await sqlite();
    write('migrations/sqlite/main/V1__one.sql', 'CREATE TABLE one (id integer);');
    write(
      'migrations/sqlite/main/V2__two.sql',
      'CREATE TABLE two (id integer);\nINSERT INTO missing VALUES (1);',
    );
    write('migrations/sqlite/main/V3__three.sql', 'CREATE TABLE three (id integer);');
    const error = await testTool.rejectionOf(sqlMigrate.migrate());
    assert.equal((error as Error).name, 'SqlQueryError');
    testMatch.same(await tablesOf(db), ['one']);
    testMatch.same(
      (await historyOf(db)).map((r) => r['version']),
      [1],
    );
  });

  test('[2.1.7] wrong file names and wrong steps in code are developer errors', async () => {
    await sqlite();
    write('migrations/sqlite/main/create_orders.sql', 'SELECT 1;');
    assert.equal(
      await testTool.rejectionCodeOf(sqlMigrate.migrate()),
      'leyyo.sql.migrate.invalid-file',
    );
    const up = (): Promise<void> => Promise.resolve();
    assert.equal(
      testTool.codeOf(() => {
        migrations.define({ connection: 'Main', version: 1, name: 'x', up });
      }),
      'leyyo.sql.migrate.invalid-step',
    );
    assert.equal(
      testTool.codeOf(() => {
        migrations.define({ connection: 'main', version: 0, name: 'x', up });
      }),
      'leyyo.sql.migrate.invalid-step',
    );
    assert.equal(
      testTool.codeOf(() => {
        seeds.define({ connection: 'main', environments: [], version: 1, name: 'x', run: up });
      }),
      'leyyo.sql.migrate.invalid-step',
    );
  });
});

describe('[2.2] seeds', () => {
  test('[2.2.1] the seeds of DEPLOY_ENV run, by version, recorded as seeds', async () => {
    const db = await sqlite();
    write('migrations/sqlite/main/V1__roles.sql', 'CREATE TABLE roles (name text PRIMARY KEY);');
    write('seeds/sqlite/main/test/S1__admin.sql', "INSERT INTO roles VALUES ('admin');");
    write('seeds/sqlite/main/production/S1__owner.sql', "INSERT INTO roles VALUES ('owner');");
    seeds.define({
      connection: 'main',
      environments: ['test', 'development'],
      version: 2,
      name: 'guest',
      run: async (d) => {
        await d.execute("INSERT INTO roles VALUES ('guest')");
      },
    });
    seeds.define({
      connection: 'main',
      environments: ['staging'],
      version: 3,
      name: 'staging-only',
      run: async (d) => {
        await d.execute("INSERT INTO roles VALUES ('staging')");
      },
    });
    await sqlMigrate.migrate();
    const [report] = await sqlMigrate.seed();
    testMatch.same(
      report?.applied.map((a) => a.name),
      ['admin', 'guest'],
    );
    testMatch.same((await db.execute('SELECT name FROM roles ORDER BY name')).rows, [
      { name: 'admin' },
      { name: 'guest' },
    ]);
    testMatch.same(
      (await historyOf(db)).map((r) => [r['kind'], r['version']]),
      [
        ['migration', 1],
        ['seed', 1],
        ['seed', 2],
      ],
    );
    testMatch.same((await sqlMigrate.seed())[0]?.applied, []);
  });
});

describe('[2.3] tasks', () => {
  test('[2.3.1] sql.migrate and sql.seed run on every attached connection that has steps', async () => {
    const main = await sqlite();
    const reports = await sqlite('reports');
    await sqlite('empty');
    write('migrations/sqlite/main/V1__a.sql', 'CREATE TABLE a (id integer);');
    write('migrations/sqlite/reports/V1__b.sql', 'CREATE TABLE b (id integer);');
    write('seeds/sqlite/reports/test/S1__b.sql', 'INSERT INTO b VALUES (1);');
    await tasks.find('sql.migrate')?.run([]);
    await tasks.find('sql.seed')?.run([]);
    testMatch.same(await tablesOf(main), ['a']);
    testMatch.same((await reports.execute('SELECT id FROM b')).rows, [{ id: 1 }]);
    testMatch.same(
      (await historyOf(main)).map((r) => r['kind']),
      ['migration'],
    );
  });

  test('[2.3.2] --<tech> [name] picks one connection, `main` without a name', async () => {
    const main = await sqlite();
    const reports = await sqlite('reports');
    write('migrations/sqlite/main/V1__a.sql', 'CREATE TABLE a (id integer);');
    write('migrations/sqlite/reports/V1__b.sql', 'CREATE TABLE b (id integer);');
    await tasks.find('sql.migrate')?.run(['--sqlite', 'reports']);
    testMatch.same(await tablesOf(main), []);
    testMatch.same(await tablesOf(reports), ['b']);
    await tasks.find('sql.migrate')?.run(['--sqlite']);
    testMatch.same(await tablesOf(main), ['a']);
  });

  test('[2.3.3] a connection that is not attached and other arguments are developer errors', async () => {
    await sqlite();
    await sqlite('reports');
    const error = (await testTool.rejectionOf(sqlMigrate.migrate(['--mysql']))) as DeveloperError;
    assert.equal(error.code, 'leyyo.sql.migrate.unknown-connection');
    testMatch.same(error.params['attached'], ['sqlite/main', 'sqlite/reports']);
    assert.equal(
      await testTool.rejectionCodeOf(sqlMigrate.seed(['--sqlite', 'audit'])),
      'leyyo.sql.migrate.unknown-connection',
    );
    assert.equal(
      await testTool.rejectionCodeOf(sqlMigrate.migrate(['main'])),
      'leyyo.sql.migrate.invalid-args',
    );
  });
});

describe('[2.4] at start', () => {
  test('[2.4.1] the hosts run nothing unless SQL_MIGRATE_ON_START and SQL_SEED_ON_START are on', async () => {
    const db = await sqlite();
    write('migrations/sqlite/main/V1__a.sql', 'CREATE TABLE a (id integer);');
    write('seeds/sqlite/main/test/S1__a.sql', 'INSERT INTO a VALUES (1);');
    await new SqlMigrateHost().migrate();
    await new SqlSeedHost().seed();
    testMatch.same(await tablesOf(db), []);
    config.$testReset();
    load({ SQL_MIGRATE_ON_START: 'true', SQL_SEED_ON_START: 'true' });
    await new SqlMigrateHost().migrate();
    await new SqlSeedHost().seed();
    testMatch.same((await db.execute('SELECT id FROM a')).rows, [{ id: 1 }]);
  });

  test('[2.4.2] at bootstrap the migrations follow SqlHost and the seeds every other hook', async () => {
    const order: string[] = [];
    @Injectable()
    class LateHost {
      /** A host loaded after the package, as an application's own. */
      @OnBootstrap()
      open(): Promise<void> {
        order.push('late');
        return Promise.resolve();
      }
    }
    SqlSqlite.create().configure(FILE).attach();
    write('migrations/sqlite/main/V1__a.sql', 'CREATE TABLE a (id integer);');
    seeds.define({
      connection: 'main',
      environments: ['test'],
      version: 1,
      name: 'a',
      run: async (d) => {
        order.push('seed');
        await d.execute('INSERT INTO a VALUES (1)');
      },
    });
    migrations.define({
      connection: 'main',
      version: 2,
      name: 'b',
      up: () => {
        order.push('migrate');
        return Promise.resolve();
      },
    });
    config.$testReset();
    load({ SQL_MIGRATE_ON_START: 'true', SQL_SEED_ON_START: 'true' });
    const lifecycle = testTool.lifecycle([SqlSeedHost, LateHost, SqlMigrateHost, SqlHost]);
    await lifecycle.start();
    try {
      assert.equal(order.at(-1), 'seed');
      assert.equal(order.indexOf('migrate') < order.indexOf('seed'), true);
      testMatch.same((await sqls.get().execute('SELECT id FROM a')).rows, [{ id: 1 }]);
    } finally {
      await lifecycle.stop();
    }
  });
});

describe('[2.5] statements of a SQL file', () => {
  test('[2.5.1] splits at the ends of statements, not inside quotes, comments or blocks', () => {
    const text = [
      '-- a comment; with a semicolon',
      'INSERT INTO t VALUES (\'a;b\', "c;d"); /* e; f */',
      'CREATE TRIGGER tr AFTER INSERT ON t BEGIN',
      "  UPDATE t SET x = CASE WHEN y = 1 THEN 'p;' ELSE 'q' END;",
      'END;',
      'DO $body$ BEGIN PERFORM 1; END $body$;',
      'SELECT $1;',
      '',
    ].join('\n');
    testMatch.same(sqlSplitter.split(text, 'postgres'), [
      '-- a comment; with a semicolon\nINSERT INTO t VALUES (\'a;b\', "c;d")',
      "/* e; f */\nCREATE TRIGGER tr AFTER INSERT ON t BEGIN\n  UPDATE t SET x = CASE WHEN y = 1 THEN 'p;' ELSE 'q' END;\nEND",
      'DO $body$ BEGIN PERFORM 1; END $body$',
      'SELECT $1',
    ]);
    testMatch.same(sqlSplitter.split("SELECT 'a\\';b';\nSELECT 2;", 'mysql'), [
      "SELECT 'a\\';b'",
      'SELECT 2',
    ]);
  });

  test('[2.5.2] a line of `/` ends a PL/SQL unit on Oracle and a line of GO a batch on SQL Server', () => {
    const plsql = [
      'CREATE TABLE t (id number);',
      'CREATE OR REPLACE PROCEDURE p IS',
      '  n number;',
      'BEGIN',
      '  SELECT 1 INTO n FROM dual;',
      'END;',
      '/',
      'INSERT INTO t VALUES (1);',
    ].join('\n');
    testMatch.same(sqlSplitter.split(plsql, 'oracle'), [
      'CREATE TABLE t (id number)',
      'CREATE OR REPLACE PROCEDURE p IS\n  n number;\nBEGIN\n  SELECT 1 INTO n FROM dual;\nEND;',
      'INSERT INTO t VALUES (1)',
    ]);
    testMatch.same(
      sqlSplitter.split(
        'CREATE TABLE [a;b] (id int)\nGO\nBEGIN TRY SELECT 1; END TRY\nBEGIN CATCH SELECT 2; END CATCH;',
        'mssql',
      ),
      [
        'CREATE TABLE [a;b] (id int)',
        'BEGIN TRY SELECT 1; END TRY\nBEGIN CATCH SELECT 2; END CATCH',
      ],
    );
  });
});
