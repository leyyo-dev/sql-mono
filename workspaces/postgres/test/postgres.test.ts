import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { config, DeveloperError, envSource, registry, Sealed } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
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
import { sqlSuite } from '@leyyo/sql/testing';
import { SqlPostgres, SqlPostgresConfig } from '@leyyo/sql-postgres';
import type { PoolClient } from 'pg';

// Runs against a real server when SQL_POSTGRES_HOST is set, with the other SQL_POSTGRES_* keys of its
// config; skipped otherwise.
const isSet =
  testTool.envOf('SQL_POSTGRES')['host'] !== undefined ||
  testTool.envOf('PG')['host'] !== undefined;

const SQL: SqlServerOptions = { host: 'localhost', database: 'x', user: 'x', password: 'x' };

// The server's keys as the process got them: the config load removes the password from the
// environment, so a later load of a suite would miss it.
const SERVER = testTool.envOf('SQL_POSTGRES');

describe.skipIf(!isSet)('[2] PostgreSQL server', () => {
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  sqlSuite(2, {
    // The suite names its connections; the values come from the loaded config.
    attach: (name) => SqlPostgres.create(name).configure(config.get(SqlPostgresConfig)).attach(),
    dialect: {
      create: (t) => `CREATE TABLE ${t} (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)`,
      drop: (t) => `DROP TABLE ${t}`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES ($1, $2)`,
      selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
      rename: (t) => `UPDATE ${t} SET name = $2 WHERE id = $1`,
      params: (id, name) => [id, name],
      readOnly: 'refuses-writes',
    },
  });
});

describe('[3.1] error mapping', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  /** An error as pg gives it. */
  const pgError = (fields: Record<string, string>): Error =>
    Object.assign(new Error('pg failed'), fields);

  it('[3.1.1] maps SQLSTATE codes and their classes', () => {
    const db = SqlPostgres.create().configure(SQL).attach();
    const cases: [string, unknown][] = [
      ['23505', SqlDuplicateError],
      ['23503', SqlIntegrityError],
      ['40P01', SqlDeadlockError],
      ['40001', SqlDeadlockError],
      ['28P01', SqlAuthenticationError],
      ['08006', SqlUnavailableError],
      ['57014', SqlTimeoutError],
      ['53300', SqlUnavailableError],
      ['42601', SqlQueryError],
      ['42P01', SqlQueryError],
      ['22P02', SqlQueryError],
      ['XX000', SqlDatabaseError],
    ];
    for (const [code, cls] of cases) {
      expect(db.mapError(pgError({ code })), code).toBeInstanceOf(cls);
    }
  });

  it('[3.1.2] RAISE EXCEPTION keeps its message; a constraint keeps its name', () => {
    const db = SqlPostgres.create().configure(SQL).attach();
    const raised = db.mapError(
      Object.assign(new Error('stock is too low'), { code: 'P0001' }),
      'order',
    );
    expect(raised).toBeInstanceOf(SqlRaisedError);
    expect(raised.message).toBe('stock is too low');
    const constraint = db.mapError(pgError({ code: '23505', constraint: 'uq_name' }));
    expect(constraint.params).toMatchObject({ constraint: 'uq_name', op: 'execute' });
  });

  it('[3.1.3] socket errors and broken connections are SqlUnavailableError', () => {
    const db = SqlPostgres.create().configure(SQL).attach();
    expect(db.mapError(pgError({ code: 'ECONNREFUSED' }))).toBeInstanceOf(SqlUnavailableError);
    expect(db.mapError(new Error('Connection terminated unexpectedly'))).toBeInstanceOf(
      SqlUnavailableError,
    );
  });

  it('[3.1.4] a server that cannot be reached stops connect', async () => {
    const db = SqlPostgres.create()
      .configure({ ...SQL, host: '127.0.0.1', port: 1, connectTimeoutMs: 1000 })
      .attach();
    await expect(db.connect()).rejects.toThrow(SqlUnavailableError);
    expect(db.isConnected).toBe(false);
  });

  it('[3.1.5] a taken key is SqlDuplicateError (409); the other constraints are SqlIntegrityError (422)', () => {
    const db = SqlPostgres.create().configure(SQL).attach();
    for (const code of ['23505', '23P01']) {
      expect(db.mapError(pgError({ code })), code).toBeInstanceOf(SqlDuplicateError);
    }
    for (const code of ['23502', '23503', '23514', '23001', '23000']) {
      expect(db.mapError(pgError({ code })), code).toBeInstanceOf(SqlIntegrityError);
    }
  });

  it('[3.1.6] the connection fields are sealed (dsr.9.1); the tuning ones are not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(SqlPostgresConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['host', 'port', 'database', 'user', 'password', 'ssl']) {
      expect(isSealed(field), field).toBe(true);
    }
    expect(isSealed('connectTimeoutMs')).toBe(false);
  });
});

describe.skipIf(!isSet)('[5] PostgreSQL commits and streams', () => {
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

  describe('[5.1] commit', () => {
    it('[5.1.1] a COMMIT answered with ROLLBACK throws; nothing was written', async () => {
      const done = db.transaction(async (tx) => {
        await tx.execute(`INSERT INTO ${TABLE} (id) VALUES (1)`);
        // The work swallows a failed statement; PostgreSQL has aborted the transaction.
        await tx.execute('SELECT * FROM leyyo_no_such_table').catch(() => undefined);
        return 'ok';
      });
      await expect(done).rejects.toThrow(SqlDatabaseError);
      const { rows } = await db.execute<{ n: string }>(`SELECT count(*) AS n FROM ${TABLE}`);
      expect(rows[0]?.n).toBe('0');
    });
  });

  describe('[5.2] streams', () => {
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

    it('[5.2.1] a stream read to its end commits and runs no ROLLBACK', async () => {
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
      expect(rows).toEqual([{ id: 1 }]);
      expect(seen).toContain('COMMIT');
      expect(seen).not.toContain('ROLLBACK');
    });

    it('[5.2.2] a developer error after BEGIN gives a healthy client back to the pool', async () => {
      const pool = db.native;
      await db.execute('SELECT 1');
      const before = pool.totalCount;
      const read = async (): Promise<void> => {
        for await (const row of db.stream('SELECT $1::int AS id', { id: 1 })) {
          expect(row).toBeUndefined();
        }
      };
      await expect(read()).rejects.toThrow(DeveloperError);
      expect(pool.totalCount).toBe(before);
    });
  });

  describe('[5.3] broken connections', () => {
    /** Ends the server session of `pid` from another connection and waits for its message. */
    const terminate = async (pid: number): Promise<void> => {
      await db.execute('SELECT pg_terminate_backend($1)', [pid]);
      await new Promise((resolve) => setTimeout(resolve, 200));
    };

    it('[5.3.1] a transaction whose session is ended fails; the process lives on', async () => {
      const done = db.transaction(async (tx) => {
        const { rows } = await tx.execute<{ pid: number }>('SELECT pg_backend_pid() AS pid');
        await terminate(rows[0]?.pid ?? 0);
        await tx.execute('SELECT 1');
      });
      await expect(done).rejects.toThrow(SqlUnavailableError);
      const { rows } = await db.execute<{ n: number }>('SELECT 1 AS n');
      expect(rows).toEqual([{ n: 1 }]);
    });

    it('[5.3.2] a stream whose session is ended fails; the process lives on', async () => {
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
      await expect(read()).rejects.toThrow(SqlUnavailableError);
      const { rows } = await db.execute<{ n: number }>('SELECT 1 AS n');
      expect(rows).toEqual([{ n: 1 }]);
    });
  });
});

describe('[3.2] timeouts', () => {
  afterEach(() => {
    config.$testReset();
  });

  it('[3.2.1] the config gives generous defaults: connect and acquire 10 s, statements 5 min, an idle stream 60 s', () => {
    config.load({
      sources: [
        testTool.source(
          { SQL_POSTGRES_HOST: 'db', SQL_POSTGRES_DATABASE: 'x', SQL_POSTGRES_USER: 'x' },
          'env',
        ),
      ],
    });
    const given = config.get(SqlPostgresConfig);
    expect(given).toMatchObject({
      connectTimeoutMs: SQL_TIMEOUT_DEFAULTS.connectMs,
      statementTimeoutMs: SQL_TIMEOUT_DEFAULTS.statementMs,
      streamIdleTimeoutMs: SQL_TIMEOUT_DEFAULTS.streamIdleMs,
    });
    expect(given.pool.acquireTimeoutMs).toBe(SQL_TIMEOUT_DEFAULTS.acquireMs);
    expect(SQL_TIMEOUT_DEFAULTS).toMatchObject({
      connectMs: 10_000,
      acquireMs: 10_000,
      statementMs: 300_000,
      streamIdleMs: 60_000,
    });
  });

  it('[3.2.2] a pool with no free client in time is SqlTimeoutError (504), not a database that is down', () => {
    const db = SqlPostgres.create().configure(SQL).attach();
    const busy = new Error('timeout exceeded when trying to connect');
    expect(db.mapError(busy)).toBeInstanceOf(SqlTimeoutError);
    expect(db.mapError(busy)).not.toBeInstanceOf(SqlUnavailableError);
    sqls.$testReset();
  });
});

describe.skipIf(!isSet)('[6] PostgreSQL timeouts', () => {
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

  describe('[6.1] a busy pool', () => {
    it('[6.1.1] with its only client held, a statement and a transaction fail within the acquire timeout', async () => {
      const db = await open({ pool: { max: 1, acquireTimeoutMs: 200 } });
      try {
        const held = await db.native.connect();
        const startedAt = Date.now();
        const error = await testTool.rejectionOf(db.execute('SELECT 1'));
        expect(error).toBeInstanceOf(SqlTimeoutError);
        expect((error as SqlTimeoutError).params).toMatchObject({ op: 'acquire' });
        await expect(db.transaction((tx) => tx.execute('SELECT 1'))).rejects.toThrow(
          SqlTimeoutError,
        );
        expect(Date.now() - startedAt).toBeLessThan(2000);
        held.release();
        // The client that came after the wait gave up went back; the pool works again.
        const { rows } = await db.execute<{ n: number }>('SELECT 1 AS n');
        expect(rows).toEqual([{ n: 1 }]);
        expect(db.native.totalCount).toBe(1);
      } finally {
        await db.close();
      }
    });

    it('[6.1.2] the pool gets the defaults: keepalive on, connect 10 s, statements 5 min', async () => {
      const db = await open({});
      try {
        expect(db.native.options).toMatchObject({
          keepAlive: true,
          connectionTimeoutMillis: 10_000,
          statement_timeout: 300_000,
        });
        const { rows } = await db.execute<{ statement_timeout: string }>('SHOW statement_timeout');
        expect(rows).toEqual([{ statement_timeout: '5min' }]);
      } finally {
        await db.close();
      }
    });
  });

  describe('[6.2] streams', () => {
    it('[6.2.1] a stream nobody reads gives its client back after the idle timeout', async () => {
      const db = await open({ pool: { max: 1, acquireTimeoutMs: 5000 }, streamIdleTimeoutMs: 100 });
      try {
        const rows = db
          .stream<{ id: number }>('SELECT generate_series(1, 2000) AS id')
          [Symbol.asyncIterator]();
        expect((await rows.next()).value).toEqual({ id: 1 });
        // The reader stops; its client is the only one, so this waits until the stream ends.
        const { rows: after } = await db.execute<{ n: number }>('SELECT 1 AS n');
        expect(after).toEqual([{ n: 1 }]);
        await expect(rows.next()).rejects.toThrow(SqlTimeoutError);
        expect(db.native.idleCount).toBe(1);
      } finally {
        await db.close();
      }
    });
  });
});
