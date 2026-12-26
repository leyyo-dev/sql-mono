import { afterEach, beforeEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { inspect } from 'node:util';
import { dirname, join } from 'node:path';
import {
  config,
  logger,
  connections,
  developerWarnings,
  Injectable,
  OnBootstrap,
  OnReady,
  packageAssets,
  tasks,
  type BaseError,
  type DeveloperError,
  Logger,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { SqlHost, sqls, type SqlBase } from '@leyyo/sql';
import { migrations, seeds, SqlMigrateHost, sqlMigrate, SqlSeedHost } from '@leyyo/sql-migrate';
import { SqlSqlite } from '@leyyo/sql-sqlite';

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

describe('migrations', () => {
  test('[sql-t153] SQL files and steps in code run in one order, by version, and are recorded', async () => {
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

  test('[sql-t154] a second run applies nothing', async () => {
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

  test('[sql-t155] a SQL file changed after it ran fails the run, which applies nothing', async () => {
    const db = await sqlite();
    write('migrations/sqlite/main/V1__one.sql', 'CREATE TABLE one (id integer);');
    await sqlMigrate.migrate();
    write('migrations/sqlite/main/V1__one.sql', 'CREATE TABLE one (id integer, name text);');
    write('migrations/sqlite/main/V2__two.sql', 'CREATE TABLE two (id integer);');
    const error = (await testTool.rejectionOf(sqlMigrate.migrate())) as DeveloperError;
    assert.equal(error.code, 'leyyo.migrate.changed-checksum');
    assert.equal(error.params['version'], 1);
    testMatch.same(await tablesOf(db), ['one']);
  });

  test('[sql-t518] a failing statement is logged by its number, its line and its text with the literals masked; no line holds the secret', async () => {
    await sqlite();
    write(
      'migrations/sqlite/main/V1__users.sql',
      "CREATE TABLE users (id integer, secret text);\n\nINSERT INTO missing VALUES (1, 'hunter2-secret');\n",
    );
    const calls: unknown[][] = [];
    for (const level of ['error', 'warn', 'info', 'debug'] as const) {
      vi.spyOn(
        Logger.prototype as unknown as Record<string, unknown>,
        level,
        'get',
      ).mockReturnValue((...args: unknown[]) => calls.push([level, ...args]));
    }
    await assert.rejects(sqlMigrate.migrate());
    testMatch.like(
      calls.find((c) => c[1] === 'a statement of a step failed'),
      [
        'error',
        'a statement of a step failed',
        {
          connection: 'main',
          version: 1,
          name: 'users',
          statement: 2,
          statements: 2,
          line: 3,
          text: "INSERT INTO missing VALUES (1, '***')",
        },
      ],
    );
    // The error of the driver, logged beside it by the engine, does not bring the text back.
    assert.ok(calls.some((c) => c[1] === 'Step failed'));
    assert.doesNotMatch(inspect(calls, { depth: 12 }), /hunter2/);
  });

  test('[sql-t519] SQL_MIGRATE_IS_ALL_OR_NOTHING: a failing migration takes back the migrations of its run, with their history, and says so', async () => {
    const db = await sqlite();
    load({ SQL_MIGRATE_IS_ALL_OR_NOTHING: 'true' });
    write('migrations/sqlite/main/V1__one.sql', 'CREATE TABLE one (id integer);');
    write('migrations/sqlite/main/V2__two.sql', 'CREATE TABLE two (id integer);');
    write('migrations/sqlite/main/V3__broken.sql', 'INSERT INTO missing VALUES (1);');
    const logs = recordLogs();
    await assert.rejects(sqlMigrate.migrate());
    testMatch.same(await tablesOf(db), []);
    // The history table was made in the same transaction, so it is gone too.
    const { rows } = await db.execute(
      "SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'leyyo_migrations'",
    );
    testMatch.same(rows, [{ n: 0 }]);
    testMatch.like(
      logs.warn.mock.calls.find((c) => c[0] === 'Migrations taken back with the failed one'),
      [
        'Migrations taken back with the failed one',
        { tech: 'sqlite', connection: 'main', versions: [1, 2], failed: 3 },
      ],
    );
    // Fixed, the next run applies all three.
    write('migrations/sqlite/main/V3__broken.sql', 'CREATE TABLE three (id integer);');
    const [report] = await sqlMigrate.migrate();
    testMatch.same(
      report?.applied.map((a) => a.version),
      [1, 2, 3],
    );
  });

  test('[sql-t520] without SQL_MIGRATE_IS_ALL_OR_NOTHING the migrations before a failure stay, and seeds keep theirs with it on', async () => {
    const db = await sqlite();
    write('migrations/sqlite/main/V1__one.sql', 'CREATE TABLE one (id integer);');
    write('migrations/sqlite/main/V2__broken.sql', 'INSERT INTO missing VALUES (1);');
    const logs = recordLogs();
    await assert.rejects(sqlMigrate.migrate());
    testMatch.same(await tablesOf(db), ['one']);
    assert.ok(
      !logs.warn.mock.calls.some((c) => c[0] === 'Migrations taken back with the failed one'),
    );
    config.$testReset();
    load({ SQL_MIGRATE_IS_ALL_OR_NOTHING: 'true' });
    write('migrations/sqlite/main/V2__broken.sql', 'CREATE TABLE two (id integer);');
    await sqlMigrate.migrate();
    write('seeds/sqlite/main/test/S1__first.sql', 'INSERT INTO one VALUES (1);');
    write('seeds/sqlite/main/test/S2__broken.sql', 'INSERT INTO missing VALUES (1);');
    await assert.rejects(sqlMigrate.seed());
    const { rows } = await db.execute('SELECT id FROM one');
    testMatch.same(rows, [{ id: 1 }]);
  });

  test('[sql-t156] a step in the history that no longer exists is a warning', async () => {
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

  test('[sql-t157] a version given twice is a developer error', async () => {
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
      'leyyo.migrate.duplicate-version',
    );
  });

  test('[sql-t158] a failing step is not recorded and its DDL is rolled back; the steps before it stay', async () => {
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

  test('[sql-t159] wrong file names and wrong steps in code are developer errors', async () => {
    await sqlite();
    write('migrations/sqlite/main/create_orders.sql', 'SELECT 1;');
    assert.equal(
      await testTool.rejectionCodeOf(sqlMigrate.migrate()),
      'leyyo.migrate.invalid-file',
    );
    const up = (): Promise<void> => Promise.resolve();
    assert.equal(
      testTool.codeOf(() => {
        migrations.define({ connection: 'Main', version: 1, name: 'x', up });
      }),
      'leyyo.migrate.invalid-step',
    );
    assert.equal(
      testTool.codeOf(() => {
        migrations.define({ connection: 'main', version: 0, name: 'x', up });
      }),
      'leyyo.migrate.invalid-step',
    );
    assert.equal(
      testTool.codeOf(() => {
        seeds.define({ connection: 'main', environments: [], version: 1, name: 'x', run: up });
      }),
      'leyyo.migrate.invalid-step',
    );
  });
});

describe('seeds', () => {
  test('[sql-t160] the seeds of DEPLOY_ENV run, by version, recorded as seeds', async () => {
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

  test('[sql-t349] without DEPLOY_ENV and NODE_ENV the seeds of production run, never the development ones', async () => {
    config.$testReset();
    // Vitest states NODE_ENV (test); neither is stated here.
    vi.stubEnv('NODE_ENV', undefined);
    vi.stubEnv('DEPLOY_ENV', undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    config.load({ sources: [testTool.source({}, 'env')] });
    const db = await sqlite();
    write('migrations/sqlite/main/V1__roles.sql', 'CREATE TABLE roles (name text PRIMARY KEY);');
    write('seeds/sqlite/main/development/S1__dev.sql', "INSERT INTO roles VALUES ('dev');");
    write('seeds/sqlite/main/production/S1__owner.sql', "INSERT INTO roles VALUES ('owner');");
    await sqlMigrate.migrate();
    await sqlMigrate.seed();
    testMatch.same((await db.execute('SELECT name FROM roles ORDER BY name')).rows, [
      { name: 'owner' },
    ]);
  });
});

describe('tasks', () => {
  test('[sql-t161] sql.migrate and sql.seed run on every attached connection that has steps', async () => {
    const main = await sqlite();
    const reports = await sqlite('reports');
    await sqlite('empty');
    write('migrations/sqlite/main/V1__a.sql', 'CREATE TABLE a (id integer);');
    write('migrations/sqlite/reports/V1__b.sql', 'CREATE TABLE b (id integer);');
    write('seeds/sqlite/reports/test/S1__b.sql', 'INSERT INTO b VALUES (1);');
    await tasks.find('sql.migrate')?.run([], new AbortController().signal);
    await tasks.find('sql.seed')?.run([], new AbortController().signal);
    testMatch.same(await tablesOf(main), ['a']);
    testMatch.same((await reports.execute('SELECT id FROM b')).rows, [{ id: 1 }]);
    testMatch.same(
      (await historyOf(main)).map((r) => r['kind']),
      ['migration'],
    );
  });

  test('[sql-t162] --<tech> [name] picks one connection, `main` without a name', async () => {
    const main = await sqlite();
    const reports = await sqlite('reports');
    write('migrations/sqlite/main/V1__a.sql', 'CREATE TABLE a (id integer);');
    write('migrations/sqlite/reports/V1__b.sql', 'CREATE TABLE b (id integer);');
    await tasks.find('sql.migrate')?.run(['--sqlite', 'reports'], new AbortController().signal);
    testMatch.same(await tablesOf(main), []);
    testMatch.same(await tablesOf(reports), ['b']);
    await tasks.find('sql.migrate')?.run(['--sqlite'], new AbortController().signal);
    testMatch.same(await tablesOf(main), ['a']);
  });

  test('[sql-t163] a connection that is not attached and other arguments are developer errors', async () => {
    await sqlite();
    await sqlite('reports');
    const error = (await testTool.rejectionOf(sqlMigrate.migrate(['--mysql']))) as DeveloperError;
    assert.equal(error.code, 'leyyo.migrate.unknown-connection');
    testMatch.same(error.params['attached'], ['sqlite/main', 'sqlite/reports']);
    assert.equal(
      await testTool.rejectionCodeOf(sqlMigrate.seed(['--sqlite', 'audit'])),
      'leyyo.migrate.unknown-connection',
    );
    assert.equal(
      await testTool.rejectionCodeOf(sqlMigrate.migrate(['main'])),
      'leyyo.migrate.invalid-args',
    );
  });
});

describe('at start', () => {
  test('[sql-t164] the hosts run nothing unless SQL_MIGRATE_ON_START and SQL_SEED_ON_START are on', async () => {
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

  test('[sql-t414] without SQL_MIGRATE_ON_START the host reads the history without the lock and warns of steps the code lacks', async () => {
    const db = await sqlite();
    write('migrations/sqlite/main/V1__a.sql', 'CREATE TABLE a (id integer);');
    const logs = recordLogs();
    // No history yet: nothing to warn about, and the check does not create it.
    await new SqlMigrateHost().migrate();
    assert.equal(
      (await db.execute("SELECT name FROM sqlite_master WHERE name = 'leyyo_migrations'")).rows
        .length,
      0,
    );
    write('migrations/sqlite/main/V2__b.sql', 'CREATE TABLE b (id integer);');
    await sqlMigrate.migrate();
    // A pod of an older image knows step 1 only.
    rmSync(join(appDir, 'migrations/sqlite/main/V2__b.sql'));
    logs.warn.mockClear();
    await new SqlMigrateHost().migrate();
    assert.equal(logs.warn.mock.calls[0]?.[0], 'The history has steps the code does not');
    testMatch.like(logs.warn.mock.calls[0][1], {
      area: 'sql',
      tech: 'sqlite',
      connection: 'main',
      versions: [2],
      latest: 1,
    });
    testMatch.same(
      (await sqlMigrate.check()).map((c) => [c.connection, c.unknown.map((r) => r.name)]),
      [['main', ['b']]],
    );
    // Turned off, nothing is read.
    config.$testReset();
    load({ SQL_MIGRATE_SHOULD_CHECK: 'false' });
    logs.warn.mockClear();
    await new SqlMigrateHost().migrate();
    assert.equal(logs.warn.mock.calls.length, 0);
  });

  test('[sql-t165] at bootstrap the migrations follow SqlHost and the seeds every other hook', async () => {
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

  test('[sql-t308] with SQL_MIGRATE_ON_START and SQL_SEED_ON_START a connection left for its first use opens at start when it has steps; one without stays idle', async () => {
    const main = SqlSqlite.create().configure(FILE).attach();
    const other = SqlSqlite.create('other').configure(FILE).attach();
    write('migrations/sqlite/main/V1__a.sql', 'CREATE TABLE a (id integer);');
    write('seeds/sqlite/main/test/S1__a.sql', 'INSERT INTO a VALUES (1);');
    config.$testReset();
    load({ SQL_MIGRATE_ON_START: 'true', SQL_SEED_ON_START: 'true' });
    const lifecycle = testTool.lifecycle([SqlSeedHost, SqlMigrateHost, SqlHost]);
    await lifecycle.start();
    try {
      assert.equal(main.isConnected, true);
      // Opened through `connections`, so its state and health check are its own.
      assert.equal(connections.find('sql', 'main')?.isIdle, false);
      assert.equal(other.isConnected, false);
      assert.equal(connections.find('sql', 'other')?.isIdle, true);
      testMatch.same((await main.execute('SELECT id FROM a')).rows, [{ id: 1 }]);
    } finally {
      await lifecycle.stop();
      connections.$testReset();
    }
  });

  test('[sql-t473] an optional connection that is down at start stops nothing: the others are migrated, its own steps run when it is back, migrations before seeds; a required one that is down stops the start', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
      connections.$testReset();
    });
    // SQLite makes the file, not its folder: a missing folder is a database that is down.
    const folder = join(appDir, 'reports-disk');
    const file = join(folder, 'reports.db');
    write('migrations/sqlite/main/V1__a.sql', 'CREATE TABLE a (id integer);');
    write('migrations/sqlite/reports/V1__r.sql', 'CREATE TABLE r (id integer);');
    write('seeds/sqlite/reports/test/S1__r.sql', 'INSERT INTO r VALUES (1);');
    config.$testReset();
    load({
      SQL_MIGRATE_ON_START: 'true',
      SQL_SEED_ON_START: 'true',
      CONNECTIONS_START_TRIES: '1',
    });
    SqlSqlite.create('reports').configure({ file }).optional().attach();
    SqlSqlite.create().configure(FILE).attach();
    const lifecycle = testTool.lifecycle([SqlSeedHost, SqlMigrateHost, SqlHost]);
    await lifecycle.start();
    try {
      testMatch.same(await tablesOf(sqls.get()), ['a']);
      assert.equal(connections.find('sql', 'reports')?.isUp, false);
      mkdirSync(folder);
      for (let at = 0; at < 200; at++) {
        await vi.advanceTimersByTimeAsync(1000);
        const reports = connections.find('sql', 'reports');
        if (reports?.isUp === true && !reports.isRestoring) {
          break;
        }
      }
      testMatch.same((await sqls.get('reports').execute('SELECT id FROM r')).rows, [{ id: 1 }]);
    } finally {
      await lifecycle.stop();
      connections.$testReset();
    }
    sqls.$testReset();
    SqlSqlite.create('reports')
      .configure({ file: join(appDir, 'no-disk', 'reports.db') })
      .attach();
    const required = testTool.lifecycle([SqlSeedHost, SqlMigrateHost, SqlHost]);
    await testTool.rejectionOf(required.start());
    assert.equal(required.state, 'failed');
  });

  test('[sql-t456] a connection attached after the migrate host ran gets its steps in the same start: in a bootstrap hook before the ready stage, in a ready hook at verify, migrations before seeds; a failing one stops the start', async () => {
    const seen: Record<string, unknown> = {};
    const steps = { isFailing: false };
    @Injectable()
    class LateSetup {
      /** Attaches a connection after the migrations of the others ran. */
      @OnBootstrap({ after: [SqlMigrateHost] })
      attach(): void {
        SqlSqlite.create('boot').configure(FILE).attach();
      }

      /** Reads what the bootstrap stage left, and attaches another one. */
      @OnReady()
      async use(): Promise<void> {
        seen['boot'] = (await sqls.get('boot').execute('SELECT id FROM b')).rows;
        SqlSqlite.create('ready').configure(FILE).attach();
      }
    }
    SqlSqlite.create().configure(FILE).attach();
    write('migrations/sqlite/main/V1__a.sql', 'CREATE TABLE a (id integer);');
    write('migrations/sqlite/boot/V1__b.sql', 'CREATE TABLE b (id integer);');
    write('seeds/sqlite/boot/test/S1__b.sql', 'INSERT INTO b VALUES (1);');
    write('seeds/sqlite/ready/test/S1__r.sql', 'INSERT INTO r VALUES (2);');
    migrations.define({
      connection: 'ready',
      version: 1,
      name: 'r',
      up: async (d) => {
        if (steps.isFailing) {
          await d.execute('CREATE TABLE');
        }
        await d.execute('CREATE TABLE r (id integer)');
      },
    });
    config.$testReset();
    load({ SQL_MIGRATE_ON_START: 'true', SQL_SEED_ON_START: 'true' });
    const lifecycle = testTool.lifecycle([SqlSeedHost, LateSetup, SqlMigrateHost, SqlHost]);
    await lifecycle.start();
    try {
      // Migrated and seeded before the first ready hook.
      testMatch.same(seen['boot'], [{ id: 1 }]);
      // Attached in a ready hook: done once the start is over.
      testMatch.same((await sqls.get('ready').execute('SELECT id FROM r')).rows, [{ id: 2 }]);
      testMatch.same(await tablesOf(sqls.get()), ['a']);
      // While the application runs nothing runs by itself; the application asks for it.
      const runtime = SqlSqlite.create('runtime').configure(FILE).attach();
      write('migrations/sqlite/runtime/V1__c.sql', 'CREATE TABLE c (id integer);');
      await testTool.flush();
      testMatch.same(await tablesOf(runtime), []);
      await sqlMigrate.migrate(['--sqlite', 'runtime']);
      testMatch.same(await tablesOf(runtime), ['c']);
    } finally {
      await lifecycle.stop();
      connections.$testReset();
    }
    // A late migration that fails stops the start, as one at bootstrap does.
    sqls.$testReset();
    SqlSqlite.create().configure(FILE).attach();
    steps.isFailing = true;
    const failing = testTool.lifecycle([SqlSeedHost, LateSetup, SqlMigrateHost, SqlHost]);
    try {
      const error = (await testTool.rejectionOf(failing.start())) as BaseError;
      testMatch.like(error.params, { target: 'SqlMigrateHost', member: 'finish' });
      assert.equal(failing.state, 'failed');
    } finally {
      connections.$testReset();
    }
  });
  // The id comes from the sql block reserved for the tests of record-39's warning in every
  // repository (sql-t457 … sql-t462; the core has t457 … t459, document t461, search t462).
  test('[sql-t460] a connection attached while the application runs is warned of once, with what did not run and how to run it; one attached during the start, or with nothing to run at start, is not', async () => {
    @Injectable()
    class LateSetup {
      /** Attaches a connection in the last stage the start still serves. */
      @OnReady()
      attach(): void {
        SqlSqlite.create('ready').configure(FILE).attach();
      }
    }
    SqlSqlite.create().configure(FILE).attach();
    config.$testReset();
    load({ SQL_MIGRATE_ON_START: 'true', SQL_SEED_ON_START: 'true' });
    developerWarnings.$testReset();
    const warn = vi.spyOn(developerWarnings, 'warn');
    const lifecycle = testTool.lifecycle([SqlSeedHost, LateSetup, SqlMigrateHost, SqlHost]);
    await lifecycle.start();
    try {
      assert.equal(warn.mock.calls.length, 0);
      const runtime = SqlSqlite.create('runtime').configure(FILE).attach();
      SqlSqlite.create('reports').configure(FILE).attach();
      const late = warn.mock.calls.filter((c) => c[0] === 'leyyo.sql.migrate.late.source');
      assert.deepEqual(
        late.map((c) => c[2]?.['connection']),
        ['runtime', 'reports'],
      );
      testMatch.like(late[0]?.[2], {
        connection: 'runtime',
        driver: 'sqlite',
        skipped: ['migrations', 'seeds'],
      });
      assert.match(
        String(late[0]?.[2]?.['fix']),
        /sqlMigrate\.migrate\(\['--sqlite', 'runtime'\]\)/,
      );
      // Nothing ran and nothing was opened for it.
      assert.equal(runtime.isConnected, false);
    } finally {
      await lifecycle.stop();
      connections.$testReset();
    }
    // Stopped: the host of the pool ended the watch, the observer with it.
    SqlSqlite.create('after-stop').configure(FILE).attach();
    assert.equal(warn.mock.calls.length, 2);
    // Without steps at start nothing is skipped, so nothing is said.
    sqls.$testReset();
    SqlSqlite.create().configure(FILE).attach();
    config.$testReset();
    load();
    const quiet = testTool.lifecycle([SqlSeedHost, SqlMigrateHost, SqlHost]);
    await quiet.start();
    try {
      SqlSqlite.create('runtime').configure(FILE).attach();
      assert.equal(warn.mock.calls.length, 2);
    } finally {
      await quiet.stop();
      connections.$testReset();
      developerWarnings.$testReset();
    }
  });

  test('[sql-t463] the warning of a SQL connection attached after the steps is really logged by the core, under a key it takes, and the application runs on', async () => {
    config.$testReset();
    config.load({
      sources: [testTool.source({ DEPLOY_ENV: 'test', SQL_MIGRATE_ON_START: 'true' }, 'env')],
    });
    SqlSqlite.create().configure(FILE).attach();
    developerWarnings.$testReset();
    const records = logger.$testCapture();
    const lines = (): typeof records =>
      records.filter((r) => r.message === 'developer warning' || r.level === 'error');
    const lifecycle = testTool.lifecycle([SqlSeedHost, SqlMigrateHost, SqlHost]);
    await lifecycle.start();
    try {
      assert.equal(lines().length, 0);
      SqlSqlite.create('late').configure(FILE).attach();
      // No spy: the core checked the key and wrote the line (a key it refuses comes out as an error).
      testMatch.like(lines(), [
        {
          level: 'warn',
          message: 'developer warning',
          error: { code: 'leyyo.sql.migrate.late.source', params: { connection: 'late' } },
        },
      ]);
    } finally {
      await lifecycle.stop();
      connections.$testReset();
      developerWarnings.$testReset();
    }
  });
});
