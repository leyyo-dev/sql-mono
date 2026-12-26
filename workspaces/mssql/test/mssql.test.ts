import { afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  SqlAuthenticationError,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlDatabaseError,
  SqlDeadlockError,
  SqlQueryError,
  SqlRaisedError,
  SqlTimeoutError,
  SqlUnavailableError,
  SQL_TIMEOUT_DEFAULTS,
  sqls,
  type SqlServerOptions,
} from '@leyyo/sql';
import { sqlSuite } from '@leyyo/sql-testing';
import {
  SQL_MSSQL_CANCEL_TIMEOUT_DEFAULT_MS,
  SQL_MSSQL_CONFIG,
  SqlMssql,
  SqlMssqlConfig,
  type SqlMssqlOptions,
} from '@leyyo/sql-mssql';
import { mssql } from '@leyyo/sql-mssql/sdk';
import type { Transaction } from 'mssql';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a real server when SQL_MSSQL_HOST is set, with the other SQL_MSSQL_* keys of its
// config; skipped otherwise.
const isSet = testTool.envOf('SQL_MSSQL')['host'] !== undefined;

const SQL: SqlServerOptions = { host: 'localhost', database: 'x', user: 'x', password: 'x' };

// The server's keys as the process got them: the config load removes the password from the
// environment, so a later load of a suite would miss it.
const SERVER = testTool.envOf('SQL_MSSQL');

describe.skipIf(!isSet)('MSSQL server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-mssql',
    target: 'SQL Server 2025 (mcr.microsoft.com/mssql/server:2025-latest)',
    kind: 'container',
  });
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  sqlSuite(2, {
    // The suite names its connections; the values come from the loaded config.
    attach: (name, uniques) =>
      SqlMssql.create(name)
        .configure(config.get(SqlMssqlConfig))
        .native({ options: { trustServerCertificate: true } })
        .uniques(uniques ?? {})
        .attach(),
    attachPool: (name, poolMax) =>
      SqlMssql.create(name)
        .configure(
          Object.assign({}, config.get(SqlMssqlConfig), {
            pool: { max: poolMax, acquireTimeoutMs: 10_000 },
          }),
        )
        .native({ options: { trustServerCertificate: true } })
        .attach(),
    insertNative: (native, t, id, name) =>
      new mssql.Request(native as Transaction)
        .input('id', id)
        .input('name', name)
        .query(`INSERT INTO ${t} (id, name) VALUES (@id, @name)`),
    dialect: {
      create: (t) => `CREATE TABLE ${t} (id INT PRIMARY KEY, name NVARCHAR(100) NOT NULL UNIQUE)`,
      drop: (t) => `DROP TABLE ${t}`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES (@id, @name)`,
      selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
      rename: (t) => `UPDATE ${t} SET name = @name WHERE id = @id`,
      params: (id, name) => ({ id, name }),
      readOnly: 'unsupported',
      fields: 'declared',
    },
  });
});

describe('error mapping', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  /** An error as mssql gives it. */
  const mssqlError = (fields: Record<string, unknown>, message = 'mssql failed'): Error =>
    Object.assign(new Error(message), fields);

  test('[sql-t169] maps the error numbers of the server', () => {
    const db = SqlMssql.create().configure(SQL).attach();
    const cases: [number, abstract new (...args: never[]) => object][] = [
      [2627, SqlDuplicateError],
      [2601, SqlDuplicateError],
      [547, SqlIntegrityError],
      [515, SqlIntegrityError],
      [1205, SqlDeadlockError],
      [18456, SqlAuthenticationError],
      [1222, SqlTimeoutError],
      [102, SqlQueryError],
      [208, SqlQueryError],
      [2812, SqlQueryError],
      [50001, SqlRaisedError],
      [9002, SqlDatabaseError],
    ];
    for (const [num, cls] of cases) {
      assert.ok(
        db.mapError(mssqlError({ number: num, code: 'EREQUEST' })) instanceof cls,
        String(num),
      );
    }
  });

  test('[sql-t170] THROW keeps its message; a constraint keeps its name', () => {
    const db = SqlMssql.create().configure(SQL).attach();
    const raised = db.mapError(mssqlError({ number: 50001 }, 'stock is too low'), 'order');
    assert.ok(raised instanceof SqlRaisedError);
    assert.equal(raised.message, 'stock is too low');
    const unique = db.mapError(
      mssqlError(
        { number: 2627 },
        "Violation of UNIQUE KEY constraint 'uq_name'. Cannot insert duplicate key in object 'dbo.users'.",
      ),
    );
    testMatch.like(unique.params, { constraint: 'uq_name' });
    const index = db.mapError(
      mssqlError(
        { number: 2601 },
        "Cannot insert duplicate key row in object 'dbo.users' with unique index 'ix_name'.",
      ),
    );
    testMatch.like(index.params, { constraint: 'ix_name' });
  });

  test('[sql-t286] a taken key names its table without the schema; the fields come from the declared uniques', () => {
    const db = SqlMssql.create()
      .configure(SQL)
      .uniques({ uq_name: ['name'] })
      .attach();
    const unique = db.mapError(
      mssqlError(
        { number: 2627 },
        "Violation of UNIQUE KEY constraint 'uq_name'. Cannot insert duplicate key in object 'dbo.users'. The duplicate key value is (ann@example.com).",
      ),
    );
    assert.ok(unique instanceof SqlDuplicateError);
    testMatch.like(unique.params, { constraint: 'uq_name', table: 'users', fields: ['name'] });
    assert.ok(!JSON.stringify(unique.params).includes('ann@'));
    const index = db.mapError(
      mssqlError(
        { number: 2601 },
        "Cannot insert duplicate key row in object 'sales.orders' with unique index 'ix_code'. The duplicate key value is (a).",
      ),
    );
    assert.ok(index instanceof SqlDuplicateError);
    assert.equal(index.table, 'orders');
    testMatch.same(index.fields, []);
  });

  test('[sql-t171] login and connection errors of mssql', () => {
    const db = SqlMssql.create().configure(SQL).attach();
    assert.ok(db.mapError(mssqlError({ code: 'ELOGIN' })) instanceof SqlAuthenticationError);
    assert.ok(db.mapError(mssqlError({ code: 'ESOCKET' })) instanceof SqlUnavailableError);
    assert.ok(db.mapError(mssqlError({ code: 'ETIMEOUT' })) instanceof SqlUnavailableError);
    assert.ok(
      db.mapError(mssqlError({ code: 'ETIMEOUT', name: 'RequestError' })) instanceof
        SqlTimeoutError,
    );
  });

  test('[sql-t172] a server that cannot be reached stops connect', async () => {
    const db = SqlMssql.create()
      .configure({ ...SQL, host: '127.0.0.1', port: 1, connectTimeoutMs: 1000 })
      .attach();
    await assert.rejects(db.connect(), SqlUnavailableError);
    assert.equal(db.isConnected, false);
  });

  test('[sql-t173] a taken key is SqlDuplicateError (409); the other constraints are SqlIntegrityError (422)', () => {
    const db = SqlMssql.create().configure(SQL).attach();
    const map = (num: number): unknown =>
      db.mapError(mssqlError({ number: num, code: 'EREQUEST' }));
    for (const num of [2627, 2601]) {
      assert.ok(map(num) instanceof SqlDuplicateError, String(num));
    }
    for (const num of [547, 515]) {
      assert.ok(map(num) instanceof SqlIntegrityError, String(num));
    }
  });

  test('[sql-t174] the connection fields are sealed (dsr.9.1); the tuning ones are not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(SqlMssqlConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['host', 'port', 'database', 'user', 'password', 'ssl', 'insecure']) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('connectTimeoutMs'), false);
  });
});

describe.skipIf(!isSet)('positional parameters', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-mssql',
    target: 'SQL Server 2025 (mcr.microsoft.com/mssql/server:2025-latest)',
    kind: 'container',
  });
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  afterEach(() => {
    sqls.$testReset();
  });

  test('[sql-t175] an array binds @p0, @p1, ...', async () => {
    const db = SqlMssql.create()
      .configure(SQL_MSSQL_CONFIG)
      .native({ options: { trustServerCertificate: true } })
      .attach();
    await db.connect();
    try {
      const result = await db.execute<{ total: number }>('SELECT @p0 + @p1 AS total', [2, 3]);
      testMatch.same(result.rows, [{ total: 5 }]);
    } finally {
      await db.close();
    }
  });
});

describe.skipIf(!isSet)('streams', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-mssql',
    target: 'SQL Server 2025 (mcr.microsoft.com/mssql/server:2025-latest)',
    kind: 'container',
  });
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  afterEach(() => {
    sqls.$testReset();
  });

  test('[sql-t176] a slow reader gets every row and no error after the last', async () => {
    const db = SqlMssql.create()
      .configure(SQL_MSSQL_CONFIG)
      .native({ options: { trustServerCertificate: true } })
      .attach();
    await db.connect();
    try {
      const rows: unknown[] = [];
      for await (const row of db.stream('SELECT 1 AS id UNION ALL SELECT 2 UNION ALL SELECT 3')) {
        rows.push(row);
        // Behind the request: it is done before the reader takes the next row.
        await testTool.settle(50);
      }
      testMatch.same(rows, [{ id: 1 }, { id: 2 }, { id: 3 }]);
    } finally {
      await db.close();
    }
  });
});

describe('timeouts', () => {
  afterEach(() => {
    sqls.$testReset();
    config.$testReset();
  });

  test('[sql-t177] the config gives generous defaults: connect 10 s, acquire 15 s, statements 5 min, an idle stream 60 s', () => {
    config.load({
      sources: [
        testTool.source(
          { SQL_MSSQL_HOST: 'db', SQL_MSSQL_DATABASE: 'x', SQL_MSSQL_USER: 'x' },
          'env',
        ),
      ],
    });
    const given = config.get(SqlMssqlConfig);
    testMatch.like(given, {
      connectTimeoutMs: SQL_TIMEOUT_DEFAULTS.connectMs,
      statementTimeoutMs: SQL_TIMEOUT_DEFAULTS.statementMs,
      streamIdleTimeoutMs: SQL_TIMEOUT_DEFAULTS.streamIdleMs,
    });
    assert.equal(given.pool.acquireTimeoutMs, SQL_TIMEOUT_DEFAULTS.acquireMs);
  });

  test('[sql-t178] a pool with no free connection in time is SqlTimeoutError (504), not a database that is down', () => {
    const db = SqlMssql.create().configure(SQL).attach();
    // What mssql makes of tarn's TimeoutError, whose name is Error.
    const busy = new Error(
      'Failed to acquire a connection from the pool: operation timed out for an unknown reason',
    );
    assert.ok(db.mapError(busy) instanceof SqlTimeoutError);
  });

  test('[sql-t179] the config bounds stopping a timed-out statement on the server at 5 s (SQL_MSSQL_CANCEL_TIMEOUT_MS)', () => {
    const base = { SQL_MSSQL_HOST: 'db', SQL_MSSQL_DATABASE: 'x', SQL_MSSQL_USER: 'x' };
    config.load({ sources: [testTool.source(base, 'env')] });
    assert.equal(config.get(SqlMssqlConfig).cancelTimeoutMs, SQL_MSSQL_CANCEL_TIMEOUT_DEFAULT_MS);
    assert.equal(SQL_MSSQL_CANCEL_TIMEOUT_DEFAULT_MS, 5000);
    config.$testReset();
    config.load({
      sources: [testTool.source({ ...base, SQL_MSSQL_CANCEL_TIMEOUT_MS: '0' }, 'env')],
    });
    assert.equal(config.get(SqlMssqlConfig).cancelTimeoutMs, 0);
  });

  test("[sql-t180] cancelTimeoutMs is tedious's cancelTimeout of every connection: 5 s by default, 0 for no limit, .native(...) kept without it", async () => {
    // No server: the driver awaits connect and keeps the pool it built.
    vi.spyOn(mssql.ConnectionPool.prototype, 'connect').mockResolvedValue(undefined);
    vi.spyOn(mssql.ConnectionPool.prototype, 'close').mockResolvedValue(undefined);
    try {
      const cancelOf = async (
        name: string,
        more: Partial<SqlMssqlOptions>,
        own: { options?: { cancelTimeout: number } } = {},
      ): Promise<unknown> => {
        const db = SqlMssql.create(name)
          .configure({ ...SQL, ...more })
          .native(own)
          .attach();
        await db.connect();
        // mssql keeps the config it was built with; its type does not name it.
        const pool = db.native as unknown as {
          readonly config: { options: { cancelTimeout?: unknown } };
        };
        return pool.config.options.cancelTimeout;
      };
      assert.equal(await cancelOf('mssql-cancel-default', {}), 5000);
      assert.equal(await cancelOf('mssql-cancel-given', { cancelTimeoutMs: 1234 }), 1234);
      assert.equal(await cancelOf('mssql-cancel-off', { cancelTimeoutMs: 0 }), 0);
      assert.equal(
        await cancelOf('mssql-cancel-native', {}, { options: { cancelTimeout: 777 } }),
        777,
      );
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe.skipIf(!isSet)('MSSQL timeouts and transactions', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-mssql',
    target: 'SQL Server 2025 (mcr.microsoft.com/mssql/server:2025-latest)',
    kind: 'container',
  });
  afterEach(() => {
    sqls.$testReset();
  });

  /** A connection to the server with a pool of one connection and the options given. */
  const open = async (more: Partial<SqlServerOptions> = {}): Promise<SqlMssql> => {
    const db = SqlMssql.create('mssql-timeouts')
      .configure({
        host: SERVER['host'] ?? 'localhost',
        ...(SERVER['port'] === undefined ? {} : { port: Number(SERVER['port']) }),
        database: SERVER['database'] ?? '',
        user: SERVER['user'] ?? '',
        password: SERVER['password'],
        pool: { max: 1, acquireTimeoutMs: 3000 },
        ...more,
      })
      .native({ options: { trustServerCertificate: true } })
      .attach();
    await db.connect();
    return db;
  };

  /** Whether the pool lends its one connection again, outside any transaction. */
  const expectFree = async (db: SqlMssql): Promise<void> => {
    assert.equal(db.native.borrowed, 0);
    const { rows } = await db.execute<{ open: number }>('SELECT @@TRANCOUNT AS [open]');
    testMatch.same(rows, [{ open: 0 }]);
  };

  describe('a transaction whose statement still runs', () => {
    test('[sql-t181] the work fails while another statement runs: the rollback waits for it, the connection goes back', async () => {
      const db = await open();
      try {
        const failing = db.transaction(async (tx) => {
          // The second fails at once (EREQINPROG): one connection runs one request at a time.
          await Promise.all([tx.execute("WAITFOR DELAY '00:00:02'"), tx.execute('SELECT 1')]);
        });
        await assert.rejects(failing);
        await expectFree(db);
      } finally {
        await db.close();
      }
    });

    test('[sql-t182] the work ends while a statement runs: the commit fails, the connection goes back', async () => {
      const db = await open();
      try {
        const left = db.transaction(async (tx) => {
          void tx.execute("WAITFOR DELAY '00:00:02'").catch(() => undefined);
          // The statement is on its way to the server when the work ends.
          await testTool.settle(100);
          return 'done';
        });
        await assert.rejects(left);
        await expectFree(db);
      } finally {
        await db.close();
      }
    });
  });

  describe('a busy pool', () => {
    test('[sql-t183] with its only connection held, a statement fails within the acquire timeout', async () => {
      const db = await open({ pool: { max: 1, acquireTimeoutMs: 200 } });
      try {
        const held = new mssql.Transaction(db.native);
        await held.begin();
        const startedAt = Date.now();
        await assert.rejects(db.execute('SELECT 1'), SqlTimeoutError);
        assert.ok(Date.now() - startedAt < 2000);
        await held.rollback();
        await expectFree(db);
      } finally {
        await db.close();
      }
    });
  });

  describe('streams', () => {
    test('[sql-t184] a stream nobody reads gives its connection back after the idle timeout', async () => {
      const db = await open({ streamIdleTimeoutMs: 100 });
      try {
        const rows = db
          .stream<{ id: number }>(
            'SELECT TOP 5000 CAST(ROW_NUMBER() OVER (ORDER BY a.object_id) AS INT) AS id FROM sys.all_objects a CROSS JOIN sys.all_objects b',
          )
          [Symbol.asyncIterator]();
        testMatch.same((await rows.next()).value, { id: 1 });
        // The reader stops; its connection is the only one, so this waits until the stream ends.
        const { rows: after } = await db.execute<{ n: number }>('SELECT 1 AS n');
        testMatch.same(after, [{ n: 1 }]);
        await assert.rejects(rows.next(), SqlTimeoutError);
      } finally {
        await db.close();
      }
    });
  });

  describe('a statement past its timeout', () => {
    /** The requests of other sessions that still run a statement holding `marker`. */
    const runningOf = async (db: SqlMssql, marker: string): Promise<number> => {
      const { rows } = await db.execute<{ n: number }>(
        'SELECT COUNT(*) AS n FROM sys.dm_exec_requests r CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) t WHERE r.session_id <> @@SPID AND t.text LIKE @marker',
        { marker: `%${marker}%` },
      );
      return rows[0]?.n ?? -1;
    };

    test('[sql-t185] is stopped on the server, alone and in a transaction, and its connection serves again', async () => {
      const db = await open({ statementTimeoutMs: 500, pool: { max: 2, acquireTimeoutMs: 3000 } });
      try {
        const marker = `leyyo-cancel-${String(Date.now())}`;
        const startedAt = Date.now();
        await assert.rejects(
          db.execute(`/* ${marker} */ WAITFOR DELAY '00:00:10'`),
          SqlTimeoutError,
        );
        await assert.rejects(
          db.transaction((tx) => tx.execute(`/* ${marker} */ WAITFOR DELAY '00:00:10'`)),
          SqlTimeoutError,
        );
        assert.ok(Date.now() - startedAt < 5000);
        assert.equal(await runningOf(db, marker), 0);
        const { rows } = await db.execute<{ n: number }>('SELECT 1 AS n');
        testMatch.same(rows, [{ n: 1 }]);
      } finally {
        await db.close();
      }
    });
  });
});

describe('settings out of range', () => {
  afterEach(() => {
    sqls.$testReset();
    config.$testReset();
  });

  test('[sql-t186] a time outside 0..2147483647 ms, a fraction or a negative count is refused in the options and at the config load', () => {
    for (const options of [
      { statementTimeoutMs: -1 },
      { statementTimeoutMs: 2_147_483_648 },
      { connectTimeoutMs: 1.5 },
      { streamIdleTimeoutMs: Number.NaN },
      { pool: { acquireTimeoutMs: Number.POSITIVE_INFINITY } },
      { pool: { max: -1 } },
      { pool: { min: 5, max: 2 } },
    ]) {
      assert.throws(
        () =>
          SqlMssql.create('bad')
            .configure({ ...SQL, ...options })
            .attach(),
        testMatch.error({ code: 'leyyo.sql.invalid-options' }),
        JSON.stringify(options),
      );
      sqls.$testReset();
    }
    assert.ok(
      SqlMssql.create('edge')
        .configure({
          ...SQL,
          ...{ statementTimeoutMs: 0, connectTimeoutMs: 2_147_483_647, pool: { min: 1, max: 1 } },
        })
        .attach(),
    );
    config.load({
      sources: [
        testTool.source(
          {
            ...{ SQL_MSSQL_HOST: 'db', SQL_MSSQL_DATABASE: 'x', SQL_MSSQL_USER: 'x' },
            SQL_MSSQL_STATEMENT_TIMEOUT_MS: '2147483648',
          },
          'env',
        ),
      ],
    });
    assert.throws(() => config.get(SqlMssqlConfig));
  });
});
