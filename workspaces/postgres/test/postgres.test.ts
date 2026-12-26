import { afterAll, afterEach, beforeAll, describe, test, onTestFinished } from 'vitest';
import { strict as assert } from 'node:assert';
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import {
  config,
  DeveloperError,
  envSource,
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
import { sqlSuite } from '@leyyo/sql-testing';
import { SqlPostgres, SqlPostgresConfig } from '@leyyo/sql-postgres';
import type { PoolClient } from 'pg';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a real server when SQL_POSTGRES_HOST is set, with the other SQL_POSTGRES_* keys of its
// config; skipped otherwise.
const isSet =
  testTool.envOf('SQL_POSTGRES')['host'] !== undefined ||
  testTool.envOf('PG')['host'] !== undefined;

const SQL: SqlServerOptions = { host: 'localhost', database: 'x', user: 'x', password: 'x' };

// The server's keys as the process got them: the config load removes the password from the
// environment, so a later load of a suite would miss it.
const SERVER = testTool.envOf('SQL_POSTGRES');

describe.skipIf(!isSet)('PostgreSQL server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-postgres',
    target: 'PostgreSQL 16 (postgres:16-alpine)',
    kind: 'container',
  });
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  sqlSuite(2, {
    // The suite names its connections; the values come from the loaded config.
    attach: (name, uniques) =>
      SqlPostgres.create(name)
        .configure(config.get(SqlPostgresConfig))
        .uniques(uniques ?? {})
        .attach(),
    attachPool: (name, poolMax) =>
      SqlPostgres.create(name)
        .configure(
          Object.assign({}, config.get(SqlPostgresConfig), {
            pool: { max: poolMax, acquireTimeoutMs: 10_000 },
          }),
        )
        .attach(),
    insertNative: (native, t, id, name) =>
      (native as PoolClient).query(`INSERT INTO ${t} (id, name) VALUES ($1, $2)`, [id, name]),
    dialect: {
      create: (t) => `CREATE TABLE ${t} (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)`,
      drop: (t) => `DROP TABLE ${t}`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES ($1, $2)`,
      selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
      rename: (t) => `UPDATE ${t} SET name = $2 WHERE id = $1`,
      params: (id, name) => [id, name],
      readOnly: 'refuses-writes',
      fields: 'reported',
    },
  });
});

describe('error mapping', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  /** An error as pg gives it. */
  const pgError = (fields: Record<string, string>): Error =>
    Object.assign(new Error('pg failed'), fields);

  test('[sql-t239] maps SQLSTATE codes and their classes', () => {
    const db = SqlPostgres.create().configure(SQL).attach();
    const cases: [string, abstract new (...args: never[]) => object][] = [
      ['23505', SqlDuplicateError],
      ['23503', SqlIntegrityError],
      ['40P01', SqlDeadlockError],
      ['40001', SqlDeadlockError],
      ['28P01', SqlAuthenticationError],
      ['08006', SqlUnavailableError],
      ['57014', SqlTimeoutError],
      ['53300', SqlQuotaError],
      ['42601', SqlQueryError],
      ['42P01', SqlQueryError],
      ['22P02', SqlQueryError],
      ['XX000', SqlDatabaseError],
    ];
    for (const [code, cls] of cases) {
      assert.ok(db.mapError(pgError({ code })) instanceof cls, code);
    }
  });

  test('[sql-t517] the free connection is counted from pool.max; a stand-in pool without options limits nothing', () => {
    const db = SqlPostgres.create().configure(SQL).attach() as unknown as {
      poolMaxOf(native: object): number | undefined;
    };
    assert.equal(db.poolMaxOf({ options: { max: 7 } }), 7);
    assert.equal(db.poolMaxOf({}), undefined);
  });

  test('[sql-t240] RAISE EXCEPTION keeps its message; a constraint keeps its name', () => {
    const db = SqlPostgres.create().configure(SQL).attach();
    const raised = db.mapError(
      Object.assign(new Error('stock is too low'), { code: 'P0001' }),
      'order',
    );
    assert.ok(raised instanceof SqlRaisedError);
    assert.equal(raised.message, 'stock is too low');
    const constraint = db.mapError(pgError({ code: '23505', constraint: 'uq_name' }));
    testMatch.like(constraint.params, { constraint: 'uq_name', op: 'execute' });
  });

  test('[sql-t284] a taken key names its table and the columns of the detail, never the values; declared fields win', () => {
    const db = SqlPostgres.create()
      .configure(SQL)
      .uniques({ 'users.uq_users_tenant_email': ['email'], uq_orders_code: ['orderCode'] })
      .attach();
    const taken = (fields: Record<string, string>): SqlDuplicateError => {
      const error = db.mapError(pgError({ code: '23505', ...fields }));
      assert.ok(error instanceof SqlDuplicateError);
      return error;
    };
    const one = taken({
      table: 'users',
      constraint: 'users_email_key',
      detail: 'Key (email)=(ann@example.com) already exists.',
    });
    testMatch.like(one.params, { table: 'users', fields: ['email'] });
    assert.ok(!JSON.stringify(one.params).includes('ann@'));
    testMatch.same(
      taken({ table: 't', detail: 'Key (org_id, "Email")=(1, a) already exists.' }).fields,
      ['org_id', 'Email'],
    );
    testMatch.same(
      taken({ table: 't', detail: 'Key (lower(email::text))=(a) already exists.' }).fields,
      [],
    );
    testMatch.same(
      taken({
        table: 'users',
        constraint: 'UQ_USERS_TENANT_EMAIL',
        detail: 'Key (tenant_id, email)=(1, a) already exists.',
      }).fields,
      ['email'],
    );
    testMatch.same(taken({ table: 'orders', constraint: 'uq_orders_code' }).fields, ['orderCode']);
    assert.equal(taken({}).table, undefined);
  });

  test('[sql-t241] socket errors and broken connections are SqlUnavailableError', () => {
    const db = SqlPostgres.create().configure(SQL).attach();
    assert.ok(db.mapError(pgError({ code: 'ECONNREFUSED' })) instanceof SqlUnavailableError);
    assert.ok(
      db.mapError(new Error('Connection terminated unexpectedly')) instanceof SqlUnavailableError,
    );
  });

  test('[sql-t242] a server that cannot be reached stops connect', async () => {
    const db = SqlPostgres.create()
      .configure({ ...SQL, host: '127.0.0.1', port: 1, connectTimeoutMs: 1000 })
      .attach();
    await assert.rejects(db.connect(), SqlUnavailableError);
    assert.equal(db.isConnected, false);
  });

  test('[sql-t243] a taken key is SqlDuplicateError (409); the other constraints are SqlIntegrityError (422)', () => {
    const db = SqlPostgres.create().configure(SQL).attach();
    for (const code of ['23505', '23P01']) {
      assert.ok(db.mapError(pgError({ code })) instanceof SqlDuplicateError, code);
    }
    for (const code of ['23502', '23503', '23514', '23001', '23000']) {
      assert.ok(db.mapError(pgError({ code })) instanceof SqlIntegrityError, code);
    }
  });

  test('[sql-t244] the connection fields are sealed (dsr.9.1); the tuning ones are not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(SqlPostgresConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['host', 'port', 'database', 'user', 'password', 'ssl', 'insecure']) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('connectTimeoutMs'), false);
  });

  test('[sql-t245] a server out of resources is SqlQuotaError (429) and never marks the connection down (dsr.10.1)', () => {
    const db = SqlPostgres.create().configure(SQL).attach();
    // too_many_connections, out_of_memory, disk_full, insufficient_resources
    for (const code of ['53300', '53200', '53100', '53000']) {
      const error = db.mapError(pgError({ code }));
      assert.ok(error instanceof SqlQuotaError, code);
      assert.equal(error instanceof SqlUnavailableError, false, code);
      assert.ok(error instanceof TooManyRequestsError, code);
    }
  });
});

describe.skipIf(!isSet)('PostgreSQL commits and streams', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-postgres',
    target: 'PostgreSQL 16 (postgres:16-alpine)',
    kind: 'container',
  });
  const TABLE = 'leyyo_pg_commit_test';
  let db: SqlPostgres;

  beforeAll(async () => {
    config.load({ sources: [envSource()] });
    db = SqlPostgres.create('pg-commit').configure(config.get(SqlPostgresConfig)).attach();
    await db.connect();
    await db.execute(`DROP TABLE IF EXISTS ${TABLE}`);
    await db.execute(`CREATE TABLE ${TABLE} (id INTEGER PRIMARY KEY)`);
  });

  afterAll(async () => {
    await db.execute(`DROP TABLE IF EXISTS ${TABLE}`);
    await db.close();
    sqls.$testReset();
    config.$testReset();
  });

  describe('commit', () => {
    test('[sql-t246] a COMMIT answered with ROLLBACK throws; nothing was written', async () => {
      const done = db.transaction(async (tx) => {
        await tx.execute(`INSERT INTO ${TABLE} (id) VALUES (1)`);
        // The work swallows a failed statement; PostgreSQL has aborted the transaction.
        await tx.execute('SELECT * FROM leyyo_no_such_table').catch(() => undefined);
        return 'ok';
      });
      await assert.rejects(done, SqlDatabaseError);
      const { rows } = await db.execute<{ n: string }>(`SELECT count(*) AS n FROM ${TABLE}`);
      assert.equal(rows[0]?.n, '0');
    });
  });

  describe('streams', () => {
    /** The statements the clients of the pool run until `stop()`. */
    const watch = (): { seen: string[]; stop: () => void } => {
      const seen: string[] = [];
      const pool = db.native;
      const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
      // Only the promise form, which streams use; pool.query passes a callback and is not watched.
      // The wrappers are own properties over the methods of the prototypes; deleting them restores.
      pool.connect = (async () => {
        const client = await connect();
        const query = client.query.bind(client) as (...args: unknown[]) => unknown;
        client.query = ((sql: unknown, ...rest: unknown[]) => {
          seen.push(typeof sql === 'string' ? sql : '?');
          return query(sql, ...rest);
        }) as typeof client.query;
        const release = client.release.bind(client);
        client.release = (e?: Error | boolean) => {
          delete (client as { query?: unknown }).query;
          release(e);
        };
        return client;
      }) as typeof pool.connect;
      return {
        seen,
        stop: () => {
          delete (pool as { connect?: unknown }).connect;
        },
      };
    };

    test('[sql-t247] a stream read to its end commits and runs no ROLLBACK', async () => {
      const watched = watch();
      const { seen } = watched;
      const rows: unknown[] = [];
      try {
        for await (const row of db.stream('SELECT 1 AS id')) {
          rows.push(row);
        }
      } finally {
        watched.stop();
      }
      testMatch.same(rows, [{ id: 1 }]);
      assert.ok(seen.includes('COMMIT'));
      assert.ok(!seen.includes('ROLLBACK'));
    });

    test('[sql-t248] a developer error after BEGIN gives a healthy client back to the pool', async () => {
      const pool = db.native;
      await db.execute('SELECT 1');
      const before = pool.totalCount;
      const read = async (): Promise<void> => {
        for await (const row of db.stream('SELECT $1::int AS id', { id: 1 })) {
          assert.equal(row, undefined);
        }
      };
      await assert.rejects(read(), DeveloperError);
      assert.equal(pool.totalCount, before);
    });
  });

  describe('broken connections', () => {
    /** Ends the server session of `pid` from another connection and waits for its message. */
    const terminate = async (pid: number): Promise<void> => {
      await db.execute('SELECT pg_terminate_backend($1)', [pid]);
      await new Promise((resolve) => setTimeout(resolve, 200));
    };

    test('[sql-t249] a transaction whose session is ended fails; the process lives on', async () => {
      const done = db.transaction(async (tx) => {
        const { rows } = await tx.execute<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        await terminate(rows[0]?.pid ?? 0);
        await tx.execute('SELECT 1');
      });
      await assert.rejects(done, SqlUnavailableError);
      const { rows } = await db.execute<{ n: number }>('SELECT 1 AS n');
      testMatch.same(rows, [{ n: 1 }]);
    });

    test('[sql-t250] a stream whose session is ended fails; the process lives on', async () => {
      const read = async (): Promise<void> => {
        let isFirst = true;
        for await (const row of db.stream<{ pid: number }>(
          'SELECT pg_backend_pid() AS pid FROM generate_series(1, 2000)',
        )) {
          if (isFirst) {
            isFirst = false;
            await terminate(row.pid);
          }
        }
      };
      await assert.rejects(read(), SqlUnavailableError);
      const { rows } = await db.execute<{ n: number }>('SELECT 1 AS n');
      testMatch.same(rows, [{ n: 1 }]);
    });
  });
});

describe('timeouts', () => {
  afterEach(() => {
    config.$testReset();
  });

  test('[sql-t251] the config gives generous defaults: connect 10 s, acquire 15 s, statements 5 min, an idle stream 60 s', () => {
    config.load({
      sources: [
        testTool.source(
          { SQL_POSTGRES_HOST: 'db', SQL_POSTGRES_DATABASE: 'x', SQL_POSTGRES_USER: 'x' },
          'env',
        ),
      ],
    });
    const given = config.get(SqlPostgresConfig);
    testMatch.like(given, {
      connectTimeoutMs: SQL_TIMEOUT_DEFAULTS.connectMs,
      statementTimeoutMs: SQL_TIMEOUT_DEFAULTS.statementMs,
      streamIdleTimeoutMs: SQL_TIMEOUT_DEFAULTS.streamIdleMs,
    });
    assert.equal(given.pool.acquireTimeoutMs, SQL_TIMEOUT_DEFAULTS.acquireMs);
    testMatch.like(SQL_TIMEOUT_DEFAULTS, {
      connectMs: 10_000,
      acquireMs: 15_000,
      statementMs: 300_000,
      streamIdleMs: 60_000,
    });
  });

  test('[sql-t252] a pool with no free client in time is SqlTimeoutError (504), not a database that is down', () => {
    const db = SqlPostgres.create().configure(SQL).attach();
    const busy = new Error('timeout exceeded when trying to connect');
    assert.ok(db.mapError(busy) instanceof SqlTimeoutError);
    assert.ok(!(db.mapError(busy) instanceof SqlUnavailableError));
    sqls.$testReset();
  });
});

describe.skipIf(!isSet)('PostgreSQL timeouts', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-postgres',
    target: 'PostgreSQL 16 (postgres:16-alpine)',
    kind: 'container',
  });
  afterEach(() => {
    sqls.$testReset();
  });

  /** A connection to the server with the pool and the timeouts given. */
  const open = async (more: Partial<SqlServerOptions>): Promise<SqlPostgres> => {
    const db = SqlPostgres.create('pg-timeouts')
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

  describe('a busy pool', () => {
    test('[sql-t253] with its only client held, a statement and a transaction fail within the acquire timeout', async () => {
      const db = await open({ pool: { max: 1, acquireTimeoutMs: 200 } });
      try {
        const held = await db.native.connect();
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
        // The client that came after the wait gave up went back; the pool works again.
        const { rows } = await db.execute<{ n: number }>('SELECT 1 AS n');
        testMatch.same(rows, [{ n: 1 }]);
        assert.equal(db.native.totalCount, 1);
      } finally {
        await db.close();
      }
    });

    test('[sql-t254] the pool gets the defaults: keepalive on, connect 10 s, statements 5 min', async () => {
      const db = await open({});
      try {
        testMatch.like(db.native.options, {
          keepAlive: true,
          keepAliveInitialDelayMillis: 10_000,
          connectionTimeoutMillis: 10_000,
          statement_timeout: 300_000,
          query_timeout: 310_000,
        });
        const { rows } = await db.execute<{ statement_timeout: string }>('SHOW statement_timeout');
        testMatch.same(rows, [{ statement_timeout: '5min' }]);
      } finally {
        await db.close();
      }
    });
  });

  describe('streams', () => {
    test('[sql-t255] a stream nobody reads gives its client back after the idle timeout', async () => {
      const db = await open({ pool: { max: 1, acquireTimeoutMs: 5000 }, streamIdleTimeoutMs: 100 });
      try {
        const rows = db
          .stream<{ id: number }>('SELECT generate_series(1, 2000) AS id')
          [Symbol.asyncIterator]();
        testMatch.same((await rows.next()).value, { id: 1 });
        // The reader stops; its client is the only one, so this waits until the stream ends.
        const { rows: after } = await db.execute<{ n: number }>('SELECT 1 AS n');
        testMatch.same(after, [{ n: 1 }]);
        await assert.rejects(rows.next(), SqlTimeoutError);
        assert.equal(db.native.idleCount, 1);
      } finally {
        await db.close();
      }
    });
  });

  describe('a server that falls silent', () => {
    /** A proxy to the server that can stop passing bytes on without closing a socket. */
    const proxy = async (): Promise<{ port: number; silence(isOn: boolean): void }> => {
      const sockets = new Set<Socket>();
      let isSilent = false;
      const server = createServer((from) => {
        const to = createConnection({
          host: SERVER['host'] ?? '',
          port: Number(SERVER['port'] ?? 5432),
        });
        const lost = isSilent;
        for (const [a, b] of [
          [from, to],
          [to, from],
        ] as const) {
          sockets.add(a);
          a.on('data', (bytes: Buffer) => {
            if (!isSilent && !lost) {
              b.write(bytes);
            }
          });
          a.on('error', () => undefined);
          a.on('close', () => b.destroy());
        }
      });
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', resolve);
      });
      onTestFinished(() => {
        sockets.forEach((s) => s.destroy());
        server.close();
      });
      return {
        port: (server.address() as AddressInfo).port,
        silence: (isOn) => {
          isSilent = isOn;
        },
      };
    };

    test('[sql-t477] costs the call its time limit and the pool its client, alone and in a transaction', async () => {
      const between = await proxy();
      const db = SqlPostgres.create('silent')
        .configure({
          host: '127.0.0.1',
          port: between.port,
          database: SERVER['database'] ?? '',
          user: SERVER['user'] ?? '',
          password: SERVER['password'],
          pool: { max: 1, acquireTimeoutMs: 5000 },
        })
        .native({ query_timeout: 300 })
        .attach();
      await db.connect();
      try {
        between.silence(true);
        await assert.rejects(db.execute('SELECT 1'), SqlTimeoutError);
        between.silence(false);
        assert.equal(db.native.totalCount, 0);
        testMatch.same((await db.execute('SELECT 1 AS n')).rows, [{ n: 1 }]);
        const startedAt = Date.now();
        await assert.rejects(
          db.transaction(async (tx) => {
            between.silence(true);
            await tx.execute('SELECT 1');
          }),
          SqlTimeoutError,
        );
        // The ROLLBACK does not wait behind the lost statement.
        assert.ok(Date.now() - startedAt < 550);
        between.silence(false);
        testMatch.same((await db.execute('SELECT 1 AS n')).rows, [{ n: 1 }]);
      } finally {
        await db.close();
      }
    });
  });

  describe('a statement past its timeout', () => {
    test('[sql-t256] is stopped by the server itself (statement_timeout), alone, in a transaction and in a stream', async () => {
      const db = await open({ statementTimeoutMs: 500, pool: { max: 2, acquireTimeoutMs: 5000 } });
      try {
        const marker = `leyyo-cancel-${String(Date.now())}`;
        const sleep = `SELECT pg_sleep(10) /* ${marker} */`;
        const startedAt = Date.now();
        await assert.rejects(db.execute(sleep), SqlTimeoutError);
        await assert.rejects(
          db.transaction((tx) => tx.execute(sleep)),
          SqlTimeoutError,
        );
        await assert.rejects(async () => {
          for await (const row of db.stream(sleep)) {
            assert.ok(row);
          }
        }, SqlTimeoutError);
        assert.ok(Date.now() - startedAt < 5000);
        const { rows } = await db.execute<{ n: number }>(
          "SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND state = 'active' AND query LIKE $1",
          [`%${marker}%`],
        );
        testMatch.same(rows, [{ n: 0 }]);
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

  test('[sql-t257] a time outside 0..2147483647 ms, a fraction or a negative count is refused in the options and at the config load', () => {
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
          SqlPostgres.create('bad')
            .configure({ ...SQL, ...options })
            .attach(),
        testMatch.error({ code: 'leyyo.sql.invalid-options' }),
        JSON.stringify(options),
      );
      sqls.$testReset();
    }
    assert.ok(
      SqlPostgres.create('edge')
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
            ...{ SQL_POSTGRES_HOST: 'db', SQL_POSTGRES_DATABASE: 'x', SQL_POSTGRES_USER: 'x' },
            SQL_POSTGRES_STATEMENT_TIMEOUT_MS: '2147483648',
          },
          'env',
        ),
      ],
    });
    assert.throws(() => config.get(SqlPostgresConfig));
  });
});
