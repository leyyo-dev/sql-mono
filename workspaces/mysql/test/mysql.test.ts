import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { config, envSource, registry, Sealed } from '@leyyo/core';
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
import { SqlMysql, SqlMysqlConfig } from '@leyyo/sql-mysql';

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

  it('[3.1.1] maps the error numbers of the server', () => {
    const db = SqlMysql.create().configure(SQL).attach();
    const cases: [number, unknown][] = [
      [1062, SqlDuplicateError],
      [1452, SqlIntegrityError],
      [1048, SqlIntegrityError],
      [3819, SqlIntegrityError],
      [1213, SqlDeadlockError],
      [1045, SqlAuthenticationError],
      [1040, SqlUnavailableError],
      [3024, SqlTimeoutError],
      [1064, SqlQueryError],
      [1146, SqlQueryError],
      [1054, SqlQueryError],
      [1105, SqlDatabaseError],
    ];
    for (const [errno, cls] of cases) {
      expect(db.mapError(mysqlError({ errno })), String(errno)).toBeInstanceOf(cls);
    }
  });

  it('[3.1.2] SIGNAL keeps its message; a constraint keeps its name', () => {
    const db = SqlMysql.create().configure(SQL).attach();
    const raised = db.mapError(mysqlError({ errno: 1644 }, 'stock is too low'), 'order');
    expect(raised).toBeInstanceOf(SqlRaisedError);
    expect(raised.message).toBe('stock is too low');
    const duplicate = db.mapError(
      mysqlError({ errno: 1062 }, "Duplicate entry 'a' for key 'users.uq_name'"),
    );
    expect(duplicate.params).toMatchObject({ constraint: 'uq_name' });
    const foreign = db.mapError(
      mysqlError(
        { errno: 1452 },
        'Cannot add or update a child row: a foreign key constraint fails (`x`.`o`, CONSTRAINT `fk_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`))',
      ),
    );
    expect(foreign.params).toMatchObject({ constraint: 'fk_user' });
  });

  it('[3.1.3] socket errors and lost connections are SqlUnavailableError', () => {
    const db = SqlMysql.create().configure(SQL).attach();
    expect(db.mapError(mysqlError({ code: 'ECONNREFUSED' }))).toBeInstanceOf(SqlUnavailableError);
    expect(db.mapError(mysqlError({ code: 'PROTOCOL_CONNECTION_LOST' }))).toBeInstanceOf(
      SqlUnavailableError,
    );
  });

  it('[3.1.4] a server that cannot be reached stops connect', async () => {
    const db = SqlMysql.create()
      .configure({ ...SQL, host: '127.0.0.1', port: 1, connectTimeoutMs: 1000 })
      .attach();
    await expect(db.connect()).rejects.toThrow(SqlUnavailableError);
    expect(db.isConnected).toBe(false);
  });

  it('[3.1.5] a taken key is SqlDuplicateError (409); the other constraints are SqlIntegrityError (422)', () => {
    const db = SqlMysql.create().configure(SQL).attach();
    for (const errno of [1022, 1062, 1586]) {
      expect(db.mapError(mysqlError({ errno })), String(errno)).toBeInstanceOf(SqlDuplicateError);
    }
    for (const errno of [1216, 1217, 1451, 1452, 1048, 1364, 3819]) {
      expect(db.mapError(mysqlError({ errno })), String(errno)).toBeInstanceOf(SqlIntegrityError);
    }
  });

  it('[3.1.6] the connection fields are sealed (dsr.9.1); the tuning ones are not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(SqlMysqlConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['host', 'port', 'database', 'user', 'password', 'ssl']) {
      expect(isSealed(field), field).toBe(true);
    }
    expect(isSealed('connectTimeoutMs')).toBe(false);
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

  it('[4.1.1] the timeout never counts the time the reader takes', async () => {
    const db = await open(200);
    try {
      // More rows than the stream buffers, so the statement waits for the reader.
      const sql =
        'WITH RECURSIVE n (id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 1000) ' +
        'SELECT id FROM n';
      let count = 0;
      for await (const row of db.stream(sql)) {
        expect(row).toBeDefined();
        if (count++ === 0) {
          await testTool.settle(400);
        }
      }
      expect(count).toBe(1000);
    } finally {
      await db.close();
    }
  });

  it('[4.1.2] a statement slower than the timeout fails with SqlTimeoutError', async () => {
    const db = await open(200);
    try {
      const read = async (): Promise<void> => {
        for await (const row of db.stream('SELECT SLEEP(2) AS slept')) {
          expect(row).toBeUndefined();
        }
      };
      await expect(read()).rejects.toThrow(SqlTimeoutError);
    } finally {
      await db.close();
    }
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
          { SQL_MYSQL_HOST: 'db', SQL_MYSQL_DATABASE: 'x', SQL_MYSQL_USER: 'x' },
          'env',
        ),
      ],
    });
    const given = config.get(SqlMysqlConfig);
    expect(given).toMatchObject({
      connectTimeoutMs: SQL_TIMEOUT_DEFAULTS.connectMs,
      statementTimeoutMs: SQL_TIMEOUT_DEFAULTS.statementMs,
      streamIdleTimeoutMs: SQL_TIMEOUT_DEFAULTS.streamIdleMs,
    });
    expect(given.pool.acquireTimeoutMs).toBe(SQL_TIMEOUT_DEFAULTS.acquireMs);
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
    it('[5.1.1] with its only connection held, a statement and a transaction fail within the acquire timeout', async () => {
      const db = await open({ pool: { max: 1, acquireTimeoutMs: 200 } });
      try {
        const held = await db.native.getConnection();
        const startedAt = Date.now();
        const error = await testTool.rejectionOf(db.execute('SELECT 1'));
        expect(error).toBeInstanceOf(SqlTimeoutError);
        expect((error as SqlTimeoutError).params).toMatchObject({ op: 'acquire' });
        await expect(db.transaction((tx) => tx.execute('SELECT 1'))).rejects.toThrow(
          SqlTimeoutError,
        );
        expect(Date.now() - startedAt).toBeLessThan(2000);
        held.release();
        // The connections that came after the waits gave up went back; the pool works again.
        const { rows } = await db.execute<{ n: number }>('SELECT 1 AS n');
        expect(rows).toEqual([{ n: 1 }]);
      } finally {
        await db.close();
      }
    });

    it('[5.1.2] the pool gets the defaults: keepalive on, connect 10 s', async () => {
      const db = await open({});
      try {
        const core = (db.native as unknown as { readonly pool: CorePool }).pool;
        expect(core.config.connectionConfig).toMatchObject({
          enableKeepAlive: true,
          connectTimeout: 10_000,
        });
      } finally {
        await db.close();
      }
    });
  });

  describe('[5.2] streams', () => {
    it('[5.2.1] a stream nobody reads gives its connection back after the idle timeout', async () => {
      const db = await open({ pool: { max: 1, acquireTimeoutMs: 5000 }, streamIdleTimeoutMs: 100 });
      try {
        const sql =
          'WITH RECURSIVE n (id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM n WHERE id < 1000) ' +
          'SELECT id FROM n';
        const rows = db.stream<{ id: number }>(sql)[Symbol.asyncIterator]();
        expect((await rows.next()).value).toEqual({ id: 1 });
        // The reader stops; its connection is the only one, so this waits until the stream ends.
        const { rows: after } = await db.execute<{ n: number }>('SELECT 1 AS n');
        expect(after).toEqual([{ n: 1 }]);
        await expect(rows.next()).rejects.toThrow(SqlTimeoutError);
      } finally {
        await db.close();
      }
    });
  });
});
