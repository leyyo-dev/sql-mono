import { afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  config,
  envSource,
  GatewayTimeoutError,
  registry,
  Sealed,
  TooManyRequestsError,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  SqlAuthenticationError,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlDatabaseError,
  SqlDeadlockError,
  SqlQueryError,
  SqlQuotaError,
  SqlRaisedError,
  SqlTimeoutError,
  SqlUnavailableError,
  SQL_TIMEOUT_DEFAULTS,
  sqls,
  type SqlServerOptions,
} from '@leyyo/sql';
import { sqlSuite } from '@leyyo/sql/testing';
import { mysql, SqlMysql, SqlMysqlConfig } from '@leyyo/sql-mysql';

// Runs against a real server when SQL_MYSQL_HOST is set, with the other SQL_MYSQL_* keys of its
// config; skipped otherwise.
const isSet = testTool.envOf('SQL_MYSQL')['host'] !== undefined;

const SQL: SqlServerOptions = { host: 'localhost', database: 'x', user: 'x', password: 'x' };

// The server's keys as the process got them: the config load removes the password from the
// environment, so a later load of a suite would miss it.
const SERVER = testTool.envOf('SQL_MYSQL');

describe.skipIf(!isSet)('[2] MySQL server', () => {
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  sqlSuite(2, {
    // The suite names its connections; the values come from the loaded config.
    attach: (name) => SqlMysql.create(name).configure(config.get(SqlMysqlConfig)).attach(),
    dialect: {
      create: (t) => `CREATE TABLE ${t} (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL UNIQUE)`,
      drop: (t) => `DROP TABLE ${t}`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES (:id, :name)`,
      selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
      rename: (t) => `UPDATE ${t} SET name = :name WHERE id = :id`,
      params: (id, name) => ({ id, name }),
      readOnly: 'refuses-writes',
    },
  });
});

describe('[3.1] error mapping', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  /** An error as mysql2 gives it. */
  const mysqlError = (fields: Record<string, unknown>, message = 'mysql failed'): Error =>
    Object.assign(new Error(message), fields);

  test('[3.1.1] maps the error numbers of the server', () => {
    const db = SqlMysql.create().configure(SQL).attach();
    const cases: [number, abstract new (...args: never[]) => object][] = [
      [1062, SqlDuplicateError],
      [1452, SqlIntegrityError],
      [1048, SqlIntegrityError],
      [3819, SqlIntegrityError],
      [1213, SqlDeadlockError],
      [1045, SqlAuthenticationError],
      [1040, SqlQuotaError],
      [3024, SqlTimeoutError],
      [1064, SqlQueryError],
      [1146, SqlQueryError],
      [1054, SqlQueryError],
      [1105, SqlDatabaseError],
    ];
    for (const [errno, cls] of cases) {
      assert.ok(db.mapError(mysqlError({ errno })) instanceof cls, String(errno));
    }
  });

  test('[3.1.2] SIGNAL keeps its message; a constraint keeps its name', () => {
    const db = SqlMysql.create().configure(SQL).attach();
    const raised = db.mapError(mysqlError({ errno: 1644 }, 'stock is too low'), 'order');
    assert.ok(raised instanceof SqlRaisedError);
    assert.equal(raised.message, 'stock is too low');
    const duplicate = db.mapError(
      mysqlError({ errno: 1062 }, "Duplicate entry 'a' for key 'users.uq_name'"),
    );
    testMatch.like(duplicate.params, { constraint: 'uq_name' });
    const foreign = db.mapError(
      mysqlError(
        { errno: 1452 },
        'Cannot add or update a child row: a foreign key constraint fails (`x`.`o`, CONSTRAINT `fk_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`))',
      ),
    );
    testMatch.like(foreign.params, { constraint: 'fk_user' });
  });

  test('[3.1.3] socket errors and lost connections are SqlUnavailableError', () => {
    const db = SqlMysql.create().configure(SQL).attach();
    assert.ok(db.mapError(mysqlError({ code: 'ECONNREFUSED' })) instanceof SqlUnavailableError);
    assert.ok(
      db.mapError(mysqlError({ code: 'PROTOCOL_CONNECTION_LOST' })) instanceof SqlUnavailableError,
    );
  });

  test('[3.1.4] a server that cannot be reached stops connect', async () => {
    const db = SqlMysql.create()
      .configure({ ...SQL, host: '127.0.0.1', port: 1, connectTimeoutMs: 1000 })
      .attach();
    await assert.rejects(db.connect(), SqlUnavailableError);
    assert.equal(db.isConnected, false);
  });

  test('[3.1.5] a taken key is SqlDuplicateError (409); the other constraints are SqlIntegrityError (422)', () => {
    const db = SqlMysql.create().configure(SQL).attach();
    for (const errno of [1022, 1062, 1586]) {
      assert.ok(db.mapError(mysqlError({ errno })) instanceof SqlDuplicateError, String(errno));
    }
    for (const errno of [1216, 1217, 1451, 1452, 1048, 1364, 3819]) {
      assert.ok(db.mapError(mysqlError({ errno })) instanceof SqlIntegrityError, String(errno));
    }
  });

  test('[3.1.6] the connection fields are sealed (dsr.9.1); the tuning ones are not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(SqlMysqlConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['host', 'port', 'database', 'user', 'password', 'ssl']) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('connectTimeoutMs'), false);
  });

  test('[3.1.7] a busy server is SqlQuotaError (429), an interrupted statement SqlTimeoutError (504); neither marks the connection down (dsr.10.1)', () => {
    const db = SqlMysql.create().configure(SQL).attach();
    // ER_CON_COUNT_ERROR, ER_TOO_MANY_USER_CONNECTIONS, ER_USER_LIMIT_REACHED
    for (const errno of [1040, 1203, 1226]) {
      const error = db.mapError(mysqlError({ errno }));
      assert.ok(error instanceof SqlQuotaError, String(errno));
      assert.ok(error instanceof TooManyRequestsError, String(errno));
    }
    // ER_QUERY_INTERRUPTED
    const interrupted = db.mapError(mysqlError({ errno: 1317 }));
    assert.ok(interrupted instanceof SqlTimeoutError);
    assert.equal(interrupted instanceof SqlUnavailableError, false);
    assert.ok(interrupted instanceof GatewayTimeoutError);
  });
});

describe.skipIf(!isSet)('[4.1] stream timeout', () => {
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  afterEach(() => {
    sqls.$testReset();
  });

  /** A connection whose statements time out after `statementTimeoutMs`. */
  const open = async (statementTimeoutMs: number): Promise<SqlMysql> => {
    const given = config.get(SqlMysqlConfig);
    const db = SqlMysql.create()
      .configure({
        host: given.host,
        port: given.port,
        database: given.database,
        user: given.user,
        password: given.password,
        statementTimeoutMs,
      })
      .attach();
    await db.connect();
    return db;
  };

  test('[4.1.1] the timeout never counts the time the reader takes', async () => {
    const db = await open(200);
    try {
      // More rows than the stream buffers, so the statement waits for the reader.
      const sql =
        'WITH RECURSIVE n (id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 1000) ' +
        'SELECT id FROM n';
      let count = 0;
      for await (const row of db.stream(sql)) {
        assert.notEqual(row, undefined);
        if (count++ === 0) {
          await testTool.settle(400);
        }
      }
      assert.equal(count, 1000);
    } finally {
      await db.close();
    }
  });

  test('[4.1.2] a statement slower than the timeout fails with SqlTimeoutError', async () => {
    const db = await open(200);
    try {
      const read = async (): Promise<void> => {
        for await (const row of db.stream('SELECT SLEEP(2) AS slept')) {
          assert.equal(row, undefined);
        }
      };
      await assert.rejects(read(), SqlTimeoutError);
    } finally {
      await db.close();
    }
  });
});

describe('[3.2] timeouts', () => {
  afterEach(() => {
    config.$testReset();
  });

  test('[3.2.1] the config gives generous defaults: connect and acquire 10 s, statements 5 min, an idle stream 60 s', () => {
    config.load({
      sources: [
        testTool.source(
          { SQL_MYSQL_HOST: 'db', SQL_MYSQL_DATABASE: 'x', SQL_MYSQL_USER: 'x' },
          'env',
        ),
      ],
    });
    const given = config.get(SqlMysqlConfig);
    testMatch.like(given, {
      connectTimeoutMs: SQL_TIMEOUT_DEFAULTS.connectMs,
      statementTimeoutMs: SQL_TIMEOUT_DEFAULTS.statementMs,
      streamIdleTimeoutMs: SQL_TIMEOUT_DEFAULTS.streamIdleMs,
    });
    assert.equal(given.pool.acquireTimeoutMs, SQL_TIMEOUT_DEFAULTS.acquireMs);
  });
});

describe.skipIf(!isSet)('[5] MySQL timeouts', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  /** A connection to the server with the pool and the timeouts given. */
  const open = async (more: Partial<SqlServerOptions>): Promise<SqlMysql> => {
    const db = SqlMysql.create('mysql-timeouts')
      .configure({
        host: SERVER['host'] ?? 'localhost',
        ...(SERVER['port'] === undefined ? {} : { port: Number(SERVER['port']) }),
        database: SERVER['database'] ?? '',
        user: SERVER['user'] ?? '',
        password: SERVER['password'],
        ...more,
      })
      .attach();
    await db.connect();
    return db;
  };

  /** The callback pool under mysql2's promise pool, with its config. */
  interface CorePool {
    readonly config: { readonly connectionConfig: Record<string, unknown> };
  }

  describe('[5.1] a busy pool', () => {
    test('[5.1.1] with its only connection held, a statement and a transaction fail within the acquire timeout', async () => {
      const db = await open({ pool: { max: 1, acquireTimeoutMs: 200 } });
      try {
        const held = await db.native.getConnection();
        const startedAt = Date.now();
        const error = await testTool.rejectionOf(db.execute('SELECT 1'));
        assert.ok(error instanceof SqlTimeoutError);
        testMatch.like(error.params, { op: 'acquire' });
        await assert.rejects(
          db.transaction((tx) => tx.execute('SELECT 1')),
          SqlTimeoutError,
        );
        assert.ok(Date.now() - startedAt < 2000);
        held.release();
        // The connections that came after the waits gave up went back; the pool works again.
        const { rows } = await db.execute<{ n: number }>('SELECT 1 AS n');
        testMatch.same(rows, [{ n: 1 }]);
      } finally {
        await db.close();
      }
    });

    test('[5.1.2] the pool gets the defaults: keepalive on, connect 10 s', async () => {
      const db = await open({});
      try {
        const core = (db.native as unknown as { readonly pool: CorePool }).pool;
        testMatch.like(core.config.connectionConfig, {
          enableKeepAlive: true,
          connectTimeout: 10_000,
        });
      } finally {
        await db.close();
      }
    });
  });

  describe('[5.2] streams', () => {
    test('[5.2.1] a stream nobody reads gives its connection back after the idle timeout', async () => {
      const db = await open({ pool: { max: 1, acquireTimeoutMs: 5000 }, streamIdleTimeoutMs: 100 });
      try {
        const sql =
          'WITH RECURSIVE n (id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 1000) ' +
          'SELECT id FROM n';
        const rows = db.stream<{ id: number }>(sql)[Symbol.asyncIterator]();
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
});

describe('[6.1] statements past the timeout', () => {
  /**
   * A connection of a fake mysql2 pool. Like mysql2, a statement past its `timeout` only rejects
   * the call: it keeps running, and every later command of the connection waits behind it.
   */
  class FakeConnection {
    isReleased = false;
    isDestroyed = false;
    private _isBusy = false;

    query(options: string | { sql: string }): Promise<[unknown[], unknown[]]> {
      const sql = typeof options === 'string' ? options : options.sql;
      if (this._isBusy) {
        return new Promise(() => undefined);
      }
      if (sql.startsWith('SELECT SLEEP')) {
        this._isBusy = true;
        return Promise.reject(
          Object.assign(new Error('Query inactivity timeout'), {
            code: 'PROTOCOL_SEQUENCE_TIMEOUT',
          }),
        );
      }
      return Promise.resolve([[], []]);
    }

    commit(): Promise<[unknown[], unknown[]]> {
      return this.query('COMMIT');
    }

    rollback(): Promise<[unknown[], unknown[]]> {
      return this.query('ROLLBACK');
    }

    release(): void {
      this.isReleased = true;
    }

    destroy(): void {
      this.isDestroyed = true;
    }
  }

  /** A fake mysql2 pool that gives a new connection on every acquire. */
  const fakePool = (): { pool: unknown; connections: FakeConnection[] } => {
    const connections: FakeConnection[] = [];
    const pool = {
      query: () => Promise.resolve([[], []]),
      getConnection: () => {
        const connection = new FakeConnection();
        connections.push(connection);
        return Promise.resolve(connection);
      },
      end: () => Promise.resolve(),
    };
    return { pool, connections };
  };

  /** A connection over the fake pool. */
  const open = async (): Promise<{ db: SqlMysql; connections: FakeConnection[] }> => {
    const { pool, connections } = fakePool();
    vi.spyOn(mysql, 'createPool').mockReturnValue(pool as ReturnType<typeof mysql.createPool>);
    const db = SqlMysql.create('mysql-stuck').configure(SQL).attach();
    await db.connect();
    return { db, connections };
  };

  /** `promise`, or a rejection after `ms`: a hang shows as a failed test, not a stuck run. */
  const within = <T>(promise: Promise<T>, ms = 500): Promise<T> =>
    Promise.race([
      promise,
      testTool.settle(ms).then(() => Promise.reject(new SqlDatabaseError({ op: 'hang' }))),
    ]);

  afterEach(() => {
    vi.restoreAllMocks();
    sqls.$testReset();
  });

  test('[6.1.1] a statement that timed out ends its connection; it never goes back to the pool', async () => {
    const { db, connections } = await open();
    await assert.rejects(db.execute('SELECT SLEEP(10)'), SqlTimeoutError);
    const [stuck] = connections;
    assert.equal(stuck?.isDestroyed, true);
    assert.equal(stuck.isReleased, false);
    // The next statement runs on another connection.
    await within(db.execute('SELECT 1'));
    assert.equal(connections.length, 2);
    assert.equal(connections[1]?.isReleased, true);
  });

  test('[6.1.2] a transaction whose statement timed out fails at once; its rollback never waits', async () => {
    const { db, connections } = await open();
    await assert.rejects(
      within(db.transaction((tx) => tx.execute('SELECT SLEEP(10)'))),
      SqlTimeoutError,
    );
    const [stuck] = connections;
    assert.equal(stuck?.isDestroyed, true);
    assert.equal(stuck.isReleased, false);
  });

  test('[6.1.3] another error gives the connection back to the pool', async () => {
    const { db, connections } = await open();
    vi.spyOn(FakeConnection.prototype, 'query').mockRejectedValueOnce(
      Object.assign(new Error('syntax'), { errno: 1064 }),
    );
    await assert.rejects(db.execute('SELEC 1'), SqlQueryError);
    assert.equal(connections[0]?.isReleased, true);
    assert.equal(connections[0].isDestroyed, false);
  });
});
