import { afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { EventEmitter } from 'node:events';
import {
  config,
  envSource,
  GatewayTimeoutError,
  networkErrors,
  registry,
  Sealed,
  TooManyRequestsError,
  Logger,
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
import { sqlSuite } from '@leyyo/sql-testing';
import {
  SQL_MYSQL_KILL_TIMEOUT_DEFAULT_MS,
  SqlMysql,
  SqlMysqlConfig,
  type SqlMysqlOptions,
} from '@leyyo/sql-mysql';
import { mysql } from '@leyyo/sql-mysql/sdk';
import type { PoolConnection } from 'mysql2/promise';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a real server when SQL_MYSQL_HOST is set, with the other SQL_MYSQL_* keys of its
// config; skipped otherwise.
const isSet = testTool.envOf('SQL_MYSQL')['host'] !== undefined;

const SQL: SqlServerOptions = { host: 'localhost', database: 'x', user: 'x', password: 'x' };

// The server's keys as the process got them: the config load removes the password from the
// environment, so a later load of a suite would miss it.
const SERVER = testTool.envOf('SQL_MYSQL');

describe.skipIf(!isSet)('MySQL server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-mysql',
    target: 'MySQL 8.4 (mysql:8.4)',
    kind: 'container',
  });
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  sqlSuite(2, {
    // The suite names its connections; the values come from the loaded config.
    attach: (name, uniques) =>
      SqlMysql.create(name)
        .configure(config.get(SqlMysqlConfig))
        .uniques(uniques ?? {})
        .attach(),
    attachPool: (name, poolMax) =>
      SqlMysql.create(name)
        .configure(
          Object.assign({}, config.get(SqlMysqlConfig), {
            pool: { max: poolMax, acquireTimeoutMs: 10_000 },
          }),
        )
        .attach(),
    insertNative: (native, t, id, name) =>
      (native as PoolConnection).query(`INSERT INTO ${t} (id, name) VALUES (?, ?)`, [id, name]),
    dialect: {
      create: (t) => `CREATE TABLE ${t} (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL UNIQUE)`,
      drop: (t) => `DROP TABLE ${t}`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES (:id, :name)`,
      selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
      rename: (t) => `UPDATE ${t} SET name = :name WHERE id = :id`,
      params: (id, name) => ({ id, name }),
      readOnly: 'refuses-writes',
      fields: 'declared',
    },
  });

  test('[sql-t389] an insert tells the AUTO_INCREMENT id it made; an update does not', async () => {
    const db = SqlMysql.create('mysql-ids').configure(config.get(SqlMysqlConfig)).attach();
    await db.connect();
    const table = `ids_${String(process.pid)}_${String(Date.now())}`;
    try {
      await db.execute(`CREATE TABLE ${table} (id INT AUTO_INCREMENT PRIMARY KEY, name TEXT)`);
      const first = await db.execute(`INSERT INTO ${table} (name) VALUES (?)`, ['a']);
      assert.equal(first.insertId, 1);
      const updated = await db.execute(`UPDATE ${table} SET name = 'b' WHERE id = 1`);
      assert.equal('insertId' in updated, false);
    } finally {
      await db.execute(`DROP TABLE IF EXISTS ${table}`);
      await db.close();
    }
  });
});

describe('error mapping', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  /** An error as mysql2 gives it. */
  const mysqlError = (fields: Record<string, unknown>, message = 'mysql failed'): Error =>
    Object.assign(new Error(message), fields);

  test('[sql-t189] maps the error numbers of the server', () => {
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

  test('[sql-t190] SIGNAL keeps its message; a constraint keeps its name', () => {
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

  test('[sql-t285] a taken key names its table; the fields come from the declared uniques', () => {
    const db = SqlMysql.create()
      .configure(SQL)
      .uniques({ uq_name: ['name'], 'users.PRIMARY': ['id'] })
      .attach();
    const taken = (message: string): SqlDuplicateError => {
      const error = db.mapError(mysqlError({ errno: 1062 }, message));
      assert.ok(error instanceof SqlDuplicateError);
      return error;
    };
    const unique = taken("Duplicate entry 'ann@example.com' for key 'users.uq_name'");
    testMatch.like(unique.params, { constraint: 'uq_name', table: 'users', fields: ['name'] });
    assert.ok(!JSON.stringify(unique.params).includes('ann@'));
    testMatch.same(taken("Duplicate entry '7' for key 'users.PRIMARY'").fields, ['id']);
    const older = taken("Duplicate entry 'a' for key 'uq_other'");
    assert.equal(older.table, undefined);
    testMatch.same(older.fields, []);
  });

  test('[sql-t191] socket errors and lost connections are SqlUnavailableError', () => {
    const db = SqlMysql.create().configure(SQL).attach();
    assert.ok(db.mapError(mysqlError({ code: 'ECONNREFUSED' })) instanceof SqlUnavailableError);
    assert.ok(
      db.mapError(mysqlError({ code: 'PROTOCOL_CONNECTION_LOST' })) instanceof SqlUnavailableError,
    );
  });

  test('[sql-t192] a server that cannot be reached stops connect', async () => {
    const db = SqlMysql.create()
      .configure({ ...SQL, host: '127.0.0.1', port: 1, connectTimeoutMs: 1000 })
      .attach();
    await assert.rejects(db.connect(), SqlUnavailableError);
    assert.equal(db.isConnected, false);
  });

  test('[sql-t193] a taken key is SqlDuplicateError (409); the other constraints are SqlIntegrityError (422)', () => {
    const db = SqlMysql.create().configure(SQL).attach();
    for (const errno of [1022, 1062, 1586]) {
      assert.ok(db.mapError(mysqlError({ errno })) instanceof SqlDuplicateError, String(errno));
    }
    for (const errno of [1216, 1217, 1451, 1452, 1048, 1364, 3819]) {
      assert.ok(db.mapError(mysqlError({ errno })) instanceof SqlIntegrityError, String(errno));
    }
  });

  test('[sql-t194] the connection fields are sealed (dsr.9.1); the tuning ones are not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(SqlMysqlConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['host', 'port', 'database', 'user', 'password', 'ssl', 'insecure']) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('connectTimeoutMs'), false);
  });

  test('[sql-t195] a busy server is SqlQuotaError (429), an interrupted statement SqlTimeoutError (504); neither marks the connection down (dsr.10.1)', () => {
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

  test('[sql-t196] every code of the network table of @leyyo/core is SqlUnavailableError', () => {
    const db = SqlMysql.create().configure(SQL).attach();
    for (const code of networkErrors.codes) {
      assert.ok(db.mapError(mysqlError({ code })) instanceof SqlUnavailableError, code);
    }
    assert.equal(db.mapError(mysqlError({ code: 'EACCES' })) instanceof SqlUnavailableError, false);
  });
});

describe.skipIf(!isSet)('stream timeout', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-mysql',
    target: 'MySQL 8.4 (mysql:8.4)',
    kind: 'container',
  });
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

  test('[sql-t197] the timeout never counts the time the reader takes', async () => {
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

  test('[sql-t198] a statement slower than the timeout fails with SqlTimeoutError', async () => {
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

describe('timeouts', () => {
  afterEach(() => {
    config.$testReset();
  });

  test('[sql-t199] the config gives generous defaults: connect and acquire 10 s, statements 5 min, an idle stream 60 s', () => {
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

  test('[sql-t200] stopping a timed-out statement takes 5 s by default, SQL_MYSQL_KILL_TIMEOUT_MS otherwise; a tuning field, never sealed', () => {
    const keys = { SQL_MYSQL_HOST: 'db', SQL_MYSQL_DATABASE: 'x', SQL_MYSQL_USER: 'x' };
    config.load({ sources: [testTool.source(keys, 'env')] });
    assert.equal(config.get(SqlMysqlConfig).killTimeoutMs, SQL_MYSQL_KILL_TIMEOUT_DEFAULT_MS);
    assert.equal(SQL_MYSQL_KILL_TIMEOUT_DEFAULT_MS, 5000);
    config.$testReset();
    config.load({
      sources: [testTool.source({ ...keys, SQL_MYSQL_KILL_TIMEOUT_MS: '0' }, 'env')],
    });
    assert.equal(config.get(SqlMysqlConfig).killTimeoutMs, 0);
    const isSealed = registry
      .decoratorsOf(SqlMysqlConfig, { member: 'killTimeoutMs' })
      .some((e) => e.def.isA(registry.get(Sealed)));
    assert.equal(isSealed, false);
  });
});

describe.skipIf(!isSet)('MySQL timeouts', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-mysql',
    target: 'MySQL 8.4 (mysql:8.4)',
    kind: 'container',
  });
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

  describe('a busy pool', () => {
    test('[sql-t201] with its only connection held, a statement and a transaction fail within the acquire timeout', async () => {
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

    test('[sql-t202] the pool gets the defaults: keepalive on, connect 10 s', async () => {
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

  describe('streams', () => {
    test('[sql-t203] a stream nobody reads gives its connection back after the idle timeout', async () => {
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

  describe('a statement past the timeout', () => {
    test('[sql-t204] is stopped on the server, not only given up by the client', async () => {
      const db = await open({ statementTimeoutMs: 200 });
      const marker = `SELECT SLEEP(30) AS leyyo_kill_${String(Date.now())}`;
      try {
        await assert.rejects(db.execute(marker), SqlTimeoutError);
        const running = async (): Promise<number> => {
          const { rows } = await db.execute<{ n: number }>(
            'SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE INFO = ?',
            [marker],
          );
          return Number(rows[0]?.n);
        };
        const startedAt = Date.now();
        while ((await running()) > 0 && Date.now() - startedAt < 5000) {
          await testTool.settle(50);
        }
        assert.equal(await running(), 0);
        assert.ok(Date.now() - startedAt < 5000);
      } finally {
        await db.close();
      }
    });
  });
});

describe('statements past the timeout', () => {
  /**
   * A connection of a fake mysql2 pool. Like mysql2, a statement past its `timeout` only rejects
   * the call: it keeps running, and every later command of the connection waits behind it.
   */
  class FakeConnection {
    static nextThreadId = 100;
    readonly threadId = FakeConnection.nextThreadId++;
    readonly statements: string[] = [];
    isReleased = false;
    isDestroyed = false;
    private _isBusy = false;

    query(options: string | { sql: string }): Promise<[unknown[], unknown[]]> {
      const sql = typeof options === 'string' ? options : options.sql;
      if (this._isBusy) {
        return new Promise(() => undefined);
      }
      this.statements.push(sql);
      if (sql === 'DEADLOCK') {
        return Promise.reject(Object.assign(new Error('Deadlock found'), { errno: 1213 }));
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

  /** What the driver does with each new connection of the pool. */
  const onConnection: { listener?: (connection: unknown) => void } = {};

  /** A fake mysql2 pool that gives a new connection on every acquire. */
  const fakePool = (): { pool: unknown; connections: FakeConnection[] } => {
    const connections: FakeConnection[] = [];
    let first = true;
    const pool = {
      getConnection: () => {
        const connection = new FakeConnection();
        if (first) {
          first = false;
        } else {
          connections.push(connection);
        }
        return Promise.resolve(connection);
      },
      end: () => Promise.resolve(),
      on: (_event: string, listener: (connection: unknown) => void) => {
        onConnection.listener = listener;
      },
    };
    return { pool, connections };
  };

  /**
   * A connection of its own that `killQuery` opens: it records its config and its statements,
   * and fails its statement with `error` when one is given.
   */
  class FakeKiller extends EventEmitter {
    readonly statements: { readonly sql: string; readonly timeout?: number }[] = [];
    readonly threadId = 5000;
    isDestroyed = false;

    constructor(
      readonly config: Record<string, unknown>,
      private readonly _error?: Error,
    ) {
      super();
    }

    query(
      options: { readonly sql: string; readonly timeout?: number },
      values?: unknown,
    ): Promise<unknown> {
      if (options.sql.startsWith('SELECT p.ID')) {
        const [id] = values as [number];
        const { leyyo_pool: pool } = this.config['connectAttributes'] as { leyyo_pool: string };
        const own = {
          id: this.threadId,
          asker: this.threadId,
          user: 'x',
          host: '10.0.0.1:50',
          command: 'Query',
          pool,
        };
        return Promise.try(() => [killing.rowsOf?.(own, id) ?? [own, { ...own, id }], []]);
      }
      this.statements.push(options);
      return this._error === undefined ? Promise.resolve([[], []]) : Promise.reject(this._error);
    }

    destroy(): void {
      this.isDestroyed = true;
    }
  }

  /** The connections `killQuery` opened, and the error their statement fails with. */
  const killers: FakeKiller[] = [];
  const killing: {
    error?: Error;
    /** The rows of the look at the threads: the asker's and the one with the id. */
    rowsOf?: (own: Record<string, unknown>, id: number) => Record<string, unknown>[];
  } = {};

  /** A connection over the fake pool; `killQuery` gets `FakeKiller`s. */
  const open = async (
    more: Partial<SqlMysqlOptions> = {},
  ): Promise<{ db: SqlMysql; connections: FakeConnection[] }> => {
    const { pool, connections } = fakePool();
    vi.spyOn(mysql, 'createPool').mockReturnValue(pool as ReturnType<typeof mysql.createPool>);
    vi.spyOn(mysql, 'createConnection').mockImplementation((config) => {
      const killer = new FakeKiller(config as Record<string, unknown>, killing.error);
      killers.push(killer);
      return Promise.resolve(killer) as unknown as ReturnType<typeof mysql.createConnection>;
    });
    const db = SqlMysql.create('mysql-stuck')
      .configure({ ...SQL, ...more })
      .attach();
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
    killers.length = 0;
    delete killing.error;
    delete killing.rowsOf;
  });

  test('[sql-t205] a statement that timed out ends its connection; it never goes back to the pool', async () => {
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

  test('[sql-t206] a transaction whose statement timed out fails at once; its rollback never waits', async () => {
    const { db, connections } = await open();
    await assert.rejects(
      within(db.transaction((tx) => tx.execute('SELECT SLEEP(10)'))),
      SqlTimeoutError,
    );
    const [stuck] = connections;
    assert.equal(stuck?.isDestroyed, true);
    assert.equal(stuck.isReleased, false);
  });

  test('[sql-t503] a deadlock ends the transaction: what follows is refused with it, and nothing is committed', async () => {
    const { db, connections } = await open();
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.execute('INSERT 1');
        await assert.rejects(tx.execute('DEADLOCK'), SqlDeadlockError);
        await assert.rejects(tx.execute('INSERT 2'), SqlDeadlockError);
      }),
      SqlDeadlockError,
    );
    testMatch.same(connections[0]?.statements, [
      'START TRANSACTION',
      'INSERT 1',
      'DEADLOCK',
      'ROLLBACK',
    ]);
    assert.equal(connections[0]?.isReleased, true);
  });

  test('[sql-t207] another error gives the connection back to the pool', async () => {
    const { db, connections } = await open();
    vi.spyOn(FakeConnection.prototype, 'query').mockRejectedValueOnce(
      Object.assign(new Error('syntax'), { errno: 1064 }),
    );
    await assert.rejects(db.execute('SELEC 1'), SqlQueryError);
    assert.equal(connections[0]?.isReleased, true);
    assert.equal(connections[0].isDestroyed, false);
  });

  test('[sql-t208] a statement that timed out is stopped on the server, from a connection of its own, without the caller waiting', async () => {
    const { db, connections } = await open();
    await assert.rejects(db.execute('SELECT SLEEP(10)'), SqlTimeoutError);
    const [stuck] = connections;
    await testTool.settle(10);
    assert.equal(killers.length, 1);
    const [killer] = killers;
    testMatch.same(killer?.statements, [
      { sql: `KILL CONNECTION ${String(stuck?.threadId)}`, timeout: 5000 },
    ]);
    testMatch.like(killer?.config, { host: 'localhost', database: 'x', connectTimeout: 5000 });
    assert.equal(killer?.isDestroyed, true);
    // The pool's own connections never run it.
    assert.equal(connections.length, 1);
  });

  test('[sql-t209] a transaction whose statement timed out stops it on the server too', async () => {
    const { db, connections } = await open();
    await assert.rejects(
      within(db.transaction((tx) => tx.execute('SELECT SLEEP(10)'))),
      SqlTimeoutError,
    );
    await testTool.settle(10);
    testMatch.same(killers[0]?.statements, [
      { sql: `KILL CONNECTION ${String(connections[0]?.threadId)}`, timeout: 5000 },
    ]);
  });

  test('[sql-t210] a kill that fails is logged as a warning and never reaches the caller; a thread already gone is no failure', async () => {
    const { db } = await open();
    const warn = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      warn,
    );
    const refused = Object.assign(new Error('Too many connections'), { errno: 1040 });
    killing.error = refused;
    await assert.rejects(db.execute('SELECT SLEEP(10)'), SqlTimeoutError);
    await testTool.settle(10);
    testMatch.same(warn.mock.calls, [
      [
        'A timed-out statement could not be stopped on the server',
        refused,
        { connection: 'mysql-stuck', driver: 'mysql', threadId: testMatch.anyOf(Number) },
      ],
    ]);
    assert.equal(killers[0]?.isDestroyed, true);
    warn.mockClear();
    killing.error = Object.assign(new Error('Unknown thread id'), { errno: 1094 });
    await db.killQuery(7);
    assert.equal(warn.mock.calls.length, 0);
  });

  test('[sql-t494] a thread that does not run that statement is left alone: the id is of another server', async () => {
    const { db } = await open();
    killing.rowsOf = (own) => [own];
    await db.killQuery(7);
    assert.equal(killers.length, 1);
    testMatch.same(killers[0]?.statements, []);
    assert.equal(killers[0]?.isDestroyed, true);
  });

  test('[sql-t498] on TiDB the kill goes out without a look: its list shows the threads of one server only', async () => {
    const { db } = await open();
    Object.defineProperty(db, 'tech', { value: 'tidb' });
    killing.rowsOf = () => [];
    await db.killQuery(7);
    testMatch.same(killers[0]?.statements, [{ sql: 'KILL QUERY 7', timeout: 5000 }]);
  });

  test('[sql-t506] a kill that connects late asks for the time that passed too', async () => {
    const { db } = await open();
    for (const [seconds, isStopped] of [
      [3, false],
      [8, true],
    ] as const) {
      const start = performance.now();
      const now = vi.spyOn(performance, 'now').mockReturnValueOnce(start);
      now.mockReturnValue(start + 5000);
      killing.rowsOf = (own, id) => [
        { ...own, pool: null },
        { ...own, id, pool: null, seconds },
      ];
      await db.killQuery(7, 3500);
      now.mockRestore();
      assert.equal(killers.at(-1)?.statements.length, isStopped ? 1 : 0, String(seconds));
    }
  });

  test('[sql-t500] only a thread of this pool is stopped; without attributes, one that ran for as long', async () => {
    const { db } = await open();
    const cases: [string, boolean, (own: Record<string, unknown>, id: number) => object[]][] = [
      ['ours', true, (own, id) => [own, { ...own, id }]],
      ['ours, as texts', true, (own, id) => [own, { ...own, id: String(id) }]],
      ['ours, idle', false, (own, id) => [own, { ...own, id, command: 'Sleep' }]],
      ['of another pool', false, (own, id) => [own, { ...own, id, pool: 'other', seconds: 99 }]],
      ['of no pool', false, (own, id) => [own, { ...own, id, pool: null, seconds: 99 }]],
      [
        'from another address, long enough',
        true,
        (own, id) => [own, { ...own, id, pool: null, host: '10.0.0.2:51', seconds: 3 }],
      ],
      [
        'from another address, too short',
        false,
        (own, id) => [own, { ...own, id, pool: null, host: '10.0.0.2:51', seconds: 2 }],
      ],
      ['gone', false, (own) => [own]],
      [
        'behind a proxy',
        false,
        (own, id) => [
          { ...own, id: 1, asker: 1 },
          { ...own, id, asker: 1 },
        ],
      ],
      [
        'no attributes, long enough',
        true,
        (own, id) => [
          { ...own, pool: null },
          { ...own, id, pool: null, seconds: 3 },
        ],
      ],
      [
        'no attributes, too short',
        false,
        (own, id) => [
          { ...own, pool: null },
          { ...own, id, pool: null, seconds: 2 },
        ],
      ],
      [
        'no attributes, another user',
        false,
        (own, id) => [
          { ...own, pool: null },
          { ...own, id, pool: null, seconds: 9, user: 'y' },
        ],
      ],
    ];
    for (const [name, isStopped, rowsOf] of cases) {
      killing.rowsOf = rowsOf as NonNullable<typeof killing.rowsOf>;
      await db.killQuery(7, 3500);
      assert.equal(killers.at(-1)?.statements.length, isStopped ? 1 : 0, name);
    }
    // A server that refuses the view of the attributes is asked without it.
    for (const [errno, isStopped] of [
      [1142, true],
      [1064, false],
    ] as const) {
      let looks = 0;
      killing.rowsOf = (own, id) => {
        looks += 1;
        if (looks === 1) {
          throw Object.assign(new Error('refused'), { errno });
        }
        return [
          { ...own, pool: null },
          { ...own, id, pool: null, seconds: 3 },
        ];
      };
      await db.killQuery(7, 3500);
      assert.equal(killers.at(-1)?.statements.length, isStopped ? 1 : 0, String(errno));
    }
    // Two open connections had the id at once, on two servers: nobody knows whose it is.
    delete killing.rowsOf;
    const opened = (): EventEmitter => {
      const stream = new EventEmitter();
      onConnection.listener?.({ threadId: 7, stream });
      return stream;
    };
    opened().emit('close');
    const second = opened();
    await db.killQuery(7, 3500);
    assert.equal(killers.at(-1)?.statements.length, 1);
    opened();
    second.emit('close');
    await db.killQuery(7, 3500);
    assert.equal(killers.at(-1)?.statements.length, 0);
  });

  test('[sql-t211] an id that is no thread, or a connection never opened, runs no kill', async () => {
    const { db } = await open();
    await db.killQuery(0);
    await db.killQuery(Number.NaN);
    const closed = SqlMysql.create('mysql-never-opened').configure(SQL).attach();
    await closed.killQuery(7);
    assert.equal(killers.length, 0);
  });

  test('[sql-t212] killTimeoutMs bounds the connect and the KILL CONNECTION; 0 sets no limit', async () => {
    const { db } = await open({ killTimeoutMs: 1234 });
    await db.killQuery(7);
    testMatch.like(killers[0]?.config, { connectTimeout: 1234 });
    testMatch.same(killers[0]?.statements, [{ sql: 'KILL CONNECTION 7', timeout: 1234 }]);
    sqls.$testReset();
    const { db: unbounded } = await open({ killTimeoutMs: 0 });
    await unbounded.killQuery(8);
    testMatch.like(killers[1]?.config, { connectTimeout: 0 });
    testMatch.same(killers[1]?.statements, [{ sql: 'KILL CONNECTION 8' }]);
  });

  test('[sql-t213] the connection a kill opens listens to its errors, so a socket that breaks never ends the process', async () => {
    const { db } = await open();
    await db.killQuery(7);
    const [killer] = killers;
    assert.equal(killer?.listenerCount('error'), 1);
    // Without a listener, emit would throw the error here.
    assert.equal(killer.emit('error', new Error('read ECONNRESET')), true);
  });
});

describe('settings out of range', () => {
  afterEach(() => {
    sqls.$testReset();
    config.$testReset();
  });

  test('[sql-t214] a time outside 0..2147483647 ms, a fraction or a negative count is refused in the options and at the config load', () => {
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
          SqlMysql.create('bad')
            .configure({ ...SQL, ...options })
            .attach(),
        testMatch.error({ code: 'leyyo.sql.invalid-options' }),
        JSON.stringify(options),
      );
      sqls.$testReset();
    }
    assert.ok(
      SqlMysql.create('edge')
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
            ...{ SQL_MYSQL_HOST: 'db', SQL_MYSQL_DATABASE: 'x', SQL_MYSQL_USER: 'x' },
            SQL_MYSQL_STATEMENT_TIMEOUT_MS: '2147483648',
          },
          'env',
        ),
      ],
    });
    assert.throws(() => config.get(SqlMysqlConfig));
  });
});

// Read before a config load of the tests above takes the secrets out of the environment.
const server = testTool.envOf('SQL_MYSQL');

describe.skipIf(server['host'] === undefined)('killQuery on a server', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  const sqlOf = async (name: string, statementTimeoutMs?: number): Promise<SqlMysql> => {
    const db = SqlMysql.create(name)
      .configure({
        host: server['host'] ?? '',
        user: server['user'] ?? '',
        password: server['password'] ?? '',
        database: server['database'] ?? '',
        ...(server['port'] === undefined ? {} : { port: Number(server['port']) }),
        ...(statementTimeoutMs === undefined ? {} : { statementTimeoutMs }),
      })
      .attach();
    await db.connect();
    return db;
  };

  test('[sql-t501] attributes and row options of the native options change nothing', async () => {
    const db = SqlMysql.create('native')
      .configure({
        host: server['host'] ?? '',
        user: server['user'] ?? '',
        password: server['password'] ?? '',
        database: server['database'] ?? '',
        ...(server['port'] === undefined ? {} : { port: Number(server['port']) }),
      })
      .native({
        nestTables: true,
        typeCast: false,
        connectAttributes: { leyyo_pool: 'mine', long: 'x'.repeat(600) },
      })
      .attach();
    await db.connect();
    const held = await db.native.getConnection();
    const running = held.query('SELECT SLEEP(20) AS s').then(
      () => 'ended',
      () => 'ended',
    );
    await testTool.settle(300);
    await db.killQuery(held.threadId, 60_000);
    assert.equal(await running, 'ended');
    held.destroy();
    await db.close();
  }, 15_000);
  const open = (statementTimeoutMs?: number): Promise<SqlMysql> =>
    sqlOf('kill', statementTimeoutMs);

  test('[sql-t495] it stops a statement of its own pool, whatever its time, and none of another', async () => {
    const db = await open();
    const other = await sqlOf('other');
    const held = await db.native.getConnection();
    const running = held.query('SELECT SLEEP(20) AS s').then(
      ([rows]) => (rows as { s: number }[])[0]?.s,
      () => 1,
    );
    await testTool.settle(300);
    await other.killQuery(held.threadId, 0);
    const still = await Promise.race([running, testTool.settle(300).then(() => 'running')]);
    assert.equal(still, 'running');
    // However short it ran by the server's clock.
    await db.killQuery(held.threadId, 60_000);
    // Its connection is ended, or SLEEP answers 1.
    assert.equal(await running, 1);
    held.destroy();
    await db.close();
    await other.close();
  }, 30_000);

  test('[sql-t499] a stored procedure of many short steps is stopped too', async () => {
    const name = `leyyo_kill_${String(process.pid)}`;
    const setup = await open();
    await setup.execute(
      `CREATE PROCEDURE ${name}() BEGIN DECLARE i INT DEFAULT 0; WHILE i < 40 DO DO SLEEP(0.6); SET i = i + 1; END WHILE; END`,
    );
    sqls.$testReset();
    const db = await open(2000);
    try {
      await assert.rejects(db.execute(`CALL ${name}()`), SqlTimeoutError);
      const isRunning = async (): Promise<boolean> => {
        const { rows } = await setup.execute(
          "SELECT ID FROM information_schema.PROCESSLIST WHERE INFO LIKE 'DO SLEEP(0.6)%' OR INFO LIKE ?",
          [`CALL ${name}%`],
        );
        return rows.length > 0;
      };
      const startedAt = Date.now();
      while ((await isRunning()) && Date.now() - startedAt < 5000) {
        await testTool.settle(50);
      }
      assert.equal(await isRunning(), false);
    } finally {
      await setup.execute(`DROP PROCEDURE IF EXISTS ${name}`);
      await db.close();
      await setup.close();
    }
  }, 30_000);
});
