import { afterEach, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  config,
  DeveloperError,
  envSource,
  GatewayTimeoutError,
  registry,
  Sealed,
} from '@leyyo/core';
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
  type SqlNativeTransaction,
} from '@leyyo/sql';
import { sqlSuite } from '@leyyo/sql-testing';
import { SqlOracle, SqlOracleConfig, type SqlOracleOptions } from '@leyyo/sql-oracle';
import { oracledb } from '@leyyo/sql-oracle/sdk';
import type { Connection } from 'oracledb';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a real server when SQL_ORACLE_HOST or SQL_ORACLE_CONNECT_STRING is set, with the
// other SQL_ORACLE_* keys of its config: in thin mode, or in thick mode when SQL_ORACLE_LIB_DIR
// names the folder of Instant Client; skipped otherwise.
const isSet =
  testTool.envOf('SQL_ORACLE')['host'] !== undefined ||
  testTool.envOf('SQL_ORACLE')['connectString'] !== undefined;

const SQL: SqlOracleOptions = { host: 'localhost', database: 'xe', user: 'x', password: 'x' };

// The server's keys as the process got them: the config load removes the password from the
// environment, so a later load of a suite would miss it.
const SERVER = testTool.envOf('SQL_ORACLE');

describe.skipIf(!isSet)('Oracle server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-oracle',
    target: 'Oracle Database 23ai Free (gvenzl/oracle-free:23-slim)',
    kind: 'container',
  });
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  sqlSuite(2, {
    // The suite names its connections; the values come from the loaded config.
    attach: (name, uniques) =>
      SqlOracle.create(name)
        .configure(config.get(SqlOracleConfig))
        .uniques(uniques ?? {})
        .attach(),
    attachPool: (name, poolMax) =>
      SqlOracle.create(name)
        .configure(
          Object.assign({}, config.get(SqlOracleConfig), {
            pool: { max: poolMax, acquireTimeoutMs: 10_000 },
          }),
        )
        .attach(),
    insertNative: (native, t, id, name) =>
      (native as Connection).execute(`INSERT INTO ${t} (id, name) VALUES (:id, :name)`, {
        id,
        name,
      }),
    dialect: {
      create: (t) =>
        `CREATE TABLE ${t} (id NUMBER PRIMARY KEY, name VARCHAR2(100) NOT NULL UNIQUE)`,
      drop: (t) => `DROP TABLE ${t} PURGE`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES (:id, :name)`,
      selectAll: (t) => `SELECT id AS "id", name AS "name" FROM ${t} ORDER BY id`,
      rename: (t) => `UPDATE ${t} SET name = :name WHERE id = :id`,
      params: (id, name) => ({ id, name }),
      readOnly: 'refuses-writes',
      // Oracle 23ai names the columns (ly-oracle); an older one names only the constraint.
      fields: 'reported',
    },
  });
});

describe.skipIf(!isSet)('Oracle ids', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-oracle',
    target: 'Oracle Database 23ai Free (gvenzl/oracle-free:23-slim)',
    kind: 'container',
  });
  test('[sql-t410] an insert with RETURNING ... INTO tells the id of its one out bind; an update without one does not', async () => {
    // The keys as the process got them: another load of the config would miss the password.
    const database = SqlOracle.create('ids')
      .configure({
        ...(SERVER['connectString'] === undefined
          ? {
              host: SERVER['host'] ?? 'localhost',
              ...(SERVER['port'] === undefined ? {} : { port: Number(SERVER['port']) }),
              database: SERVER['database'] ?? '',
            }
          : { connectString: SERVER['connectString'] }),
        user: SERVER['user'] ?? '',
        password: SERVER['password'],
      })
      .attach();
    await database.connect();
    const table = `ids_${String(process.pid)}`;
    try {
      await database.execute(
        `CREATE TABLE ${table} (id NUMBER GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name VARCHAR2(10))`,
      );
      const out = { dir: oracledb.BIND_OUT, type: oracledb.NUMBER };
      const first = await database.execute(
        `INSERT INTO ${table} (name) VALUES (:name) RETURNING id INTO :id`,
        { name: 'a', id: out },
      );
      assert.equal(first.insertId, 1);
      assert.equal(first.affected, 1);
      const second = await database.execute(
        `INSERT INTO ${table} (name) VALUES (:1) RETURNING id INTO :2`,
        ['b', out],
      );
      assert.equal(second.insertId, 2);
      const updated = await database.execute(`UPDATE ${table} SET name = 'c' WHERE id = 1`);
      assert.equal('insertId' in updated, false);
    } finally {
      await database.execute(`DROP TABLE ${table} PURGE`).catch(() => undefined);
      await database.close();
      sqls.$testReset();
    }
  });
});

describe.skipIf(!isSet)('Oracle long texts', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-oracle',
    target: 'Oracle Database 23ai Free (gvenzl/oracle-free:23-slim)',
    kind: 'container',
  });
  test('[sql-t483] a statement that waits for a locked row ends at statementTimeoutMs, alone and in a transaction', async () => {
    const database = SqlOracle.create('locked')
      .configure({
        ...(SERVER['connectString'] === undefined
          ? {
              host: SERVER['host'] ?? 'localhost',
              ...(SERVER['port'] === undefined ? {} : { port: Number(SERVER['port']) }),
              database: SERVER['database'] ?? '',
            }
          : { connectString: SERVER['connectString'] }),
        ...(SERVER['libDir'] === undefined ? {} : { libDir: SERVER['libDir'] }),
        user: SERVER['user'] ?? '',
        password: SERVER['password'],
        statementTimeoutMs: 1000,
      })
      .attach();
    await database.connect();
    const table = `locked_${String(process.pid)}`;
    const locking = `SELECT id FROM ${table} FOR UPDATE`;
    try {
      await database.execute(`CREATE TABLE ${table} (id NUMBER PRIMARY KEY)`);
      await database.execute(`INSERT INTO ${table} (id) VALUES (1)`);
      const locked = Promise.withResolvers<undefined>();
      const release = Promise.withResolvers<undefined>();
      const holder = database.transaction(async () => {
        await database.execute(locking);
        locked.resolve(undefined);
        await release.promise;
      });
      await locked.promise;
      const startedAt = performance.now();
      const errors = await Promise.all([
        testTool.rejectionOf(database.execute(locking)),
        testTool.rejectionOf(database.transaction(() => database.execute(locking))),
      ]);
      const tookMs = performance.now() - startedAt;
      release.resolve(undefined);
      await holder;
      for (const error of errors) {
        assert.ok(error instanceof SqlTimeoutError, String(error));
      }
      assert.ok(tookMs < 5000, String(tookMs));
      // The pool goes on once the lock is free.
      const { rows } = await database.execute(locking);
      assert.equal(rows.length, 1);
    } finally {
      await database.execute(`DROP TABLE ${table} PURGE`).catch(() => undefined);
      await database.close();
      sqls.$testReset();
    }
  }, 60_000);

  test('[sql-t324] a string longer than a VARCHAR2 bind is written as a CLOB, by position and by name', async () => {
    config.load({ sources: [envSource()] });
    const database = SqlOracle.create('long-text').configure(config.get(SqlOracleConfig)).attach();
    await database.connect();
    const table = `long_text_${String(process.pid)}`;
    try {
      await database.execute(`CREATE TABLE ${table} (id NUMBER PRIMARY KEY, body CLOB)`);
      const long = 'x'.repeat(100_000);
      await database.execute(`INSERT INTO ${table} (id, body) VALUES (:1, :2)`, [1, long]);
      await database.execute(`INSERT INTO ${table} (id, body) VALUES (:id, :body)`, {
        id: 2,
        body: `${long}y`,
      });
      await database.execute(`INSERT INTO ${table} (id, body) VALUES (:1, :2)`, [3, 'short']);
      const { rows } = await database.execute<{ id: number; n: number }>(
        `SELECT id AS "id", DBMS_LOB.GETLENGTH(body) AS "n" FROM ${table} ORDER BY id`,
      );
      assert.deepEqual(
        rows.map((r) => [r.id, r.n]),
        [
          [1, 100_000],
          [2, 100_001],
          [3, 5],
        ],
      );
    } finally {
      await database.execute(`DROP TABLE ${table} PURGE`).catch(() => undefined);
      await database.close();
      sqls.$testReset();
      config.$testReset();
    }
  }, 60_000);
});

describe('error mapping', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  /** An error as oracledb gives it. */
  const oracleError = (fields: Record<string, unknown>, message = 'oracle failed'): Error =>
    Object.assign(new Error(message), fields);

  test('[sql-t217] maps the error numbers of Oracle', () => {
    const db = SqlOracle.create().configure(SQL).attach();
    const cases: [number, abstract new (...args: never[]) => object][] = [
      [1, SqlDuplicateError],
      [2291, SqlIntegrityError],
      [1400, SqlIntegrityError],
      [60, SqlDeadlockError],
      [8177, SqlDeadlockError],
      [1017, SqlAuthenticationError],
      [28000, SqlAuthenticationError],
      [3113, SqlUnavailableError],
      [12541, SqlUnavailableError],
      [1013, SqlTimeoutError],
      [3156, SqlTimeoutError],
      [900, SqlQueryError],
      [904, SqlQueryError],
      [942, SqlQueryError],
      [20001, SqlRaisedError],
      [600, SqlDatabaseError],
    ];
    for (const [errorNum, cls] of cases) {
      assert.ok(db.mapError(oracleError({ errorNum })) instanceof cls, String(errorNum));
    }
  });

  test('[sql-t218] RAISE_APPLICATION_ERROR keeps its own message; a constraint keeps its name', () => {
    const db = SqlOracle.create().configure(SQL).attach();
    const raised = db.mapError(
      oracleError({ errorNum: 20001 }, 'ORA-20001: stock is too low\nORA-06512: at line 1'),
      'order',
    );
    assert.ok(raised instanceof SqlRaisedError);
    assert.equal(raised.message, 'stock is too low');
    const unique = db.mapError(
      oracleError({ errorNum: 1 }, 'ORA-00001: unique constraint (APP.UQ_NAME) violated'),
    );
    testMatch.like(unique.params, { constraint: 'UQ_NAME' });
  });

  test('[sql-t287] a taken key names the table and the columns Oracle 23ai tells, in the case the code writes them; declared fields win', () => {
    const db = SqlOracle.create()
      .configure(SQL)
      .uniques({ uq_orders_code: ['orderCode'] })
      .attach();
    const taken = (message: string): SqlDuplicateError => {
      const error = db.mapError(oracleError({ errorNum: 1 }, message));
      assert.ok(error instanceof SqlDuplicateError);
      return error;
    };
    const unique = taken(
      "ORA-00001: unique constraint (APP.UQ_USERS) violated on table APP.USERS columns (ORG_ID, EMAIL)\nORA-03301: (ORA-00001 details) row with column values (ORG_ID:1, EMAIL:'ann@example.com') already exists",
    );
    testMatch.like(unique.params, {
      constraint: 'UQ_USERS',
      table: 'users',
      fields: ['org_id', 'email'],
    });
    assert.ok(!JSON.stringify(unique.params).includes('ann@'));
    testMatch.same(
      taken(
        'ORA-00001: unique constraint (APP.UQ_X) violated on table APP."Users" columns ("eMail")',
      ).fields,
      ['eMail'],
    );
    testMatch.same(taken('ORA-00001: unique constraint (APP.UQ_ORDERS_CODE) violated').fields, [
      'orderCode',
    ]);
    testMatch.same(taken('ORA-00001: unique constraint (APP.UQ_NAME) violated').fields, []);
  });

  test('[sql-t219] errors of oracledb itself, by their code', () => {
    const db = SqlOracle.create().configure(SQL).attach();
    assert.ok(db.mapError(oracleError({ code: 'NJS-503' })) instanceof SqlUnavailableError);
    assert.ok(db.mapError(oracleError({ code: 'NJS-500' })) instanceof SqlUnavailableError);
    assert.ok(db.mapError(oracleError({ code: 'NJS-123' })) instanceof SqlTimeoutError);
    assert.ok(db.mapError(oracleError({ code: 'ECONNRESET' })) instanceof SqlUnavailableError);
    assert.ok(
      db.mapError(oracleError({}, 'ORA-12541: Cannot connect. No listener')) instanceof
        SqlUnavailableError,
    );
  });

  test('[sql-t220] needs a host and a service, or a connect string', async () => {
    const missing = SqlOracle.create().configure({ user: 'x', password: 'x' }).attach();
    await assert.rejects(missing.connect(), DeveloperError);
    sqls.$testReset();
    const db = SqlOracle.create()
      .configure({ user: 'x', password: 'x', connectString: '127.0.0.1:1/x' })
      .attach();
    // Nothing listens there: the connect string is taken, and only the server is missing.
    const error = await testTool.rejectionOf(db.connect());
    assert.notEqual(error, undefined);
    assert.ok(!(error instanceof DeveloperError));
  });

  test('[sql-t221] a server that cannot be reached stops connect', async () => {
    const db = SqlOracle.create()
      .configure({ ...SQL, host: '127.0.0.1', port: 1, connectTimeoutMs: 1000 })
      .attach();
    await assert.rejects(db.connect(), SqlUnavailableError);
    assert.equal(db.isConnected, false);
  });

  test('[sql-t222] a unique index the rows already break is a constraint error without a name', () => {
    const db = SqlOracle.create().configure(SQL).attach();
    const duplicate = db.mapError(
      oracleError(
        { errorNum: 1452, code: 'ORA-01452' },
        'ORA-01452: cannot CREATE UNIQUE INDEX; duplicate keys found\n' +
          'Help: https://docs.oracle.com/error-help/db/ora-01452/',
      ),
    );
    assert.ok(duplicate instanceof SqlDuplicateError);
    assert.equal(duplicate.params['constraint'], undefined);
  });

  test('[sql-t223] thick mode: a lost contact, and a code with an unknown number, are unavailable', () => {
    const db = SqlOracle.create().configure(SQL).attach();
    const lost = oracleError(
      { errorNum: 12547, code: 'NJS-500' },
      'NJS-500: connection to Oracle Database was closed or broken',
    );
    assert.ok(db.mapError(lost) instanceof SqlUnavailableError);
    assert.ok(
      db.mapError(oracleError({ errorNum: 99999, code: 'NJS-503' })) instanceof SqlUnavailableError,
    );
  });

  test('[sql-t224] a taken key is SqlDuplicateError (409); the other constraints are SqlIntegrityError (422)', () => {
    const db = SqlOracle.create().configure(SQL).attach();
    for (const errorNum of [1, 1452]) {
      assert.ok(
        db.mapError(oracleError({ errorNum })) instanceof SqlDuplicateError,
        String(errorNum),
      );
    }
    for (const errorNum of [2290, 2291, 2292, 1400, 1407]) {
      assert.ok(
        db.mapError(oracleError({ errorNum })) instanceof SqlIntegrityError,
        String(errorNum),
      );
    }
  });

  test('[sql-t225] the connection fields are sealed (dsr.9.1); the tuning ones are not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(SqlOracleConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of [
      'host',
      'port',
      'database',
      'user',
      'password',
      'ssl',
      'connectString',
      'libDir',
      'insecure',
    ]) {
      assert.equal(isSealed(field), true, field);
    }
    assert.equal(isSealed('statementTimeoutMs'), false);
  });

  test('[sql-t226] a connection whose rollback failed is dropped, not given back to the pool', async () => {
    const db = SqlOracle.create().configure(SQL).attach();
    const closes: unknown[] = [];
    const broken = Object.assign(new Error('rollback failed'), { code: 'NJS-500' });
    const connection = {
      rollback: () => Promise.reject(broken),
      close: (options?: unknown) => {
        closes.push(options);
        return Promise.resolve();
      },
    };
    const pool = { getConnection: () => Promise.resolve(connection) };
    const begin = (
      db as unknown as {
        begin(native: unknown, options: object): Promise<SqlNativeTransaction>;
      }
    ).begin.bind(db);
    const tx = await begin(pool, {});
    await assert.rejects(tx.rollback(), (e: unknown) => {
      assert.equal(e, broken);
      return true;
    });
    testMatch.same(closes, [{ drop: true }]);
  });

  test('[sql-t341] a level Oracle has not runs as the next stronger one it has', async () => {
    const db = SqlOracle.create().configure(SQL).attach();
    const sent: string[] = [];
    const connection = {
      execute: (sql: string) => {
        sent.push(sql);
        return Promise.resolve({});
      },
    };
    const pool = { getConnection: () => Promise.resolve(connection) };
    const begin = (
      db as unknown as {
        begin(native: unknown, options: object): Promise<SqlNativeTransaction>;
      }
    ).begin.bind(db);
    for (const isolation of [
      'read-uncommitted',
      'read-committed',
      'repeatable-read',
      'serializable',
    ]) {
      await begin(pool, { isolation });
    }
    testMatch.same(sent, [
      'SET TRANSACTION ISOLATION LEVEL READ COMMITTED',
      'SET TRANSACTION ISOLATION LEVEL READ COMMITTED',
      'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
      'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE',
    ]);
  });

  test('[sql-t227] the NJS codes oracledb really gives: a call timeout is 504, a broken or refused connection 503', () => {
    const db = SqlOracle.create().configure(SQL).attach();
    // oracledb rewrites DPI-1067 to NJS-123 in thick mode; thin mode gives NJS-123 itself
    const timeout = db.mapError(
      oracleError({ code: 'NJS-123' }, 'NJS-123: call timeout of 1000 ms exceeded'),
    );
    assert.ok(timeout instanceof SqlTimeoutError);
    assert.ok(timeout instanceof GatewayTimeoutError);
    // closed (DPI-1080, lost session), lost contact, not established, connect timeout, refused,
    // end of file, unknown host, and an invalid or closed connection (DPI-1010)
    for (const code of [
      'NJS-500',
      'NJS-501',
      'NJS-503',
      'NJS-510',
      'NJS-511',
      'NJS-521',
      'NJS-530',
      'NJS-003',
    ]) {
      assert.ok(db.mapError(oracleError({ code })) instanceof SqlUnavailableError, code);
    }
    // ORA-00600 comes as NJS-500 too: oracledb has closed the session
    assert.ok(
      db.mapError(oracleError({ errorNum: 600, code: 'NJS-500' })) instanceof SqlUnavailableError,
    );
    // the codes of the thick client never reach the caller; they are not mapped
    for (const code of ['DPI-1067', 'DPI-1080', 'DPI-1010']) {
      assert.ok(db.mapError(oracleError({ code })) instanceof SqlDatabaseError, code);
    }
  });

  test('[sql-t228] a statement or a stream that failed keeps its own error when its connection cannot be given back', async () => {
    const db = SqlOracle.create().configure(SQL).attach();
    const failed = Object.assign(new Error('NJS-123: call timeout of 500 ms exceeded'), {
      code: 'NJS-123',
    });
    const closes: unknown[] = [];
    const connection = {
      execute: () => Promise.reject(failed),
      queryStream: () => {
        throw failed;
      },
      close: () => {
        closes.push('close');
        return Promise.reject(
          Object.assign(new Error('NJS-003: invalid connection'), { code: 'NJS-003' }),
        );
      },
    };
    const pool = { getConnection: () => Promise.resolve(connection) };
    const internals = db as unknown as {
      run(native: unknown, sql: string): Promise<unknown>;
      streamRows(native: unknown, sql: string): AsyncGenerator;
    };
    await assert.rejects(internals.run.call(db, pool, 'SELECT 1 FROM DUAL'), (e: unknown) => {
      assert.equal(e, failed);
      return true;
    });
    await assert.rejects(
      async () => {
        for await (const row of internals.streamRows.call(db, pool, 'SELECT 1 FROM DUAL')) {
          assert.ok(row);
        }
      },
      (e: unknown) => {
        assert.equal(e, failed);
        return true;
      },
    );
    testMatch.same(closes, ['close', 'close']);
  });

  test('[sql-t385] a statement, a commit and a rollback that succeeded stay done when their connection cannot be given back', async () => {
    const db = SqlOracle.create().configure(SQL).attach();
    const calls: string[] = [];
    const connection = {
      execute: () => {
        calls.push('execute');
        return Promise.resolve({ rows: [], rowsAffected: 1 });
      },
      commit: () => {
        calls.push('commit');
        return Promise.resolve();
      },
      rollback: () => {
        calls.push('rollback');
        return Promise.resolve();
      },
      close: () => {
        calls.push('close');
        return Promise.reject(
          Object.assign(new Error('NJS-003: invalid connection'), { code: 'NJS-003' }),
        );
      },
    };
    const pool = { getConnection: () => Promise.resolve(connection) };
    const internals = db as unknown as {
      run(native: unknown, sql: string): Promise<{ affected?: number }>;
      begin(native: unknown, options: object): Promise<SqlNativeTransaction>;
    };
    await internals.run.call(db, pool, 'UPDATE t SET a = 1');
    await (await internals.begin.call(db, pool, {})).commit();
    await (await internals.begin.call(db, pool, {})).rollback();
    testMatch.same(calls, ['execute', 'close', 'commit', 'close', 'rollback', 'close']);
  });
});

describe('timeouts', () => {
  afterEach(() => {
    sqls.$testReset();
    config.$testReset();
  });

  test('[sql-t229] the config gives generous defaults: connect and acquire 10 s, statements 5 min, an idle stream 60 s', () => {
    config.load({
      sources: [testTool.source({ SQL_ORACLE_HOST: 'db', SQL_ORACLE_USER: 'x' }, 'env')],
    });
    const given = config.get(SqlOracleConfig);
    testMatch.like(given, {
      connectTimeoutMs: SQL_TIMEOUT_DEFAULTS.connectMs,
      statementTimeoutMs: SQL_TIMEOUT_DEFAULTS.statementMs,
      streamIdleTimeoutMs: SQL_TIMEOUT_DEFAULTS.streamIdleMs,
    });
    assert.equal(given.pool.acquireTimeoutMs, SQL_TIMEOUT_DEFAULTS.acquireMs);
  });

  test('[sql-t230] the pool queue timing out (NJS-040) is SqlTimeoutError (504), not a database that is down', () => {
    const db = SqlOracle.create().configure(SQL).attach();
    const busy = Object.assign(new Error('NJS-040: connection request timeout'), {
      code: 'NJS-040',
    });
    assert.ok(db.mapError(busy) instanceof SqlTimeoutError);
  });
});

describe.skipIf(!isSet)('Oracle timeouts', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-oracle',
    target: 'Oracle Database 23ai Free (gvenzl/oracle-free:23-slim)',
    kind: 'container',
  });
  afterEach(() => {
    sqls.$testReset();
  });

  /** A connection to the server with a pool of one connection and the options given. */
  const open = async (more: Partial<SqlOracleOptions> = {}): Promise<SqlOracle> => {
    const db = SqlOracle.create('oracle-timeouts')
      .configure({
        ...(SERVER['connectString'] === undefined
          ? {
              host: SERVER['host'] ?? 'localhost',
              ...(SERVER['port'] === undefined ? {} : { port: Number(SERVER['port']) }),
              database: SERVER['database'] ?? '',
            }
          : { connectString: SERVER['connectString'] }),
        ...(SERVER['libDir'] === undefined ? {} : { libDir: SERVER['libDir'] }),
        user: SERVER['user'] ?? '',
        password: SERVER['password'],
        pool: { max: 1, acquireTimeoutMs: 5000 },
        ...more,
      })
      .attach();
    await db.connect();
    return db;
  };

  test('[sql-t231] with its only connection held, a statement fails within the acquire timeout', async () => {
    const db = await open({ pool: { max: 1, acquireTimeoutMs: 200 } });
    try {
      const held = await db.native.getConnection();
      const startedAt = Date.now();
      const error = await testTool.rejectionOf(db.execute('SELECT 1 FROM DUAL'));
      assert.ok(error instanceof SqlTimeoutError);
      assert.ok(Date.now() - startedAt < 2000);
      await held.close();
      const { rows } = await db.execute('SELECT 1 AS n FROM DUAL');
      testMatch.same(rows, [{ N: 1 }]);
    } finally {
      await db.close();
    }
  });

  test('[sql-t232] a stream nobody reads gives its connection back after the idle timeout', async () => {
    const db = await open({ streamIdleTimeoutMs: 100 });
    try {
      const rows = db
        .stream<{ ID: number }>('SELECT LEVEL AS id FROM DUAL CONNECT BY LEVEL <= 2000')
        [Symbol.asyncIterator]();
      testMatch.same((await rows.next()).value, { ID: 1 });
      // The reader stops; its connection is the only one, so this waits until the stream ends.
      const { rows: after } = await db.execute('SELECT 1 AS n FROM DUAL');
      testMatch.same(after, [{ N: 1 }]);
      await assert.rejects(rows.next(), SqlTimeoutError);
    } finally {
      await db.close();
    }
  });

  test('[sql-t233] a statement past its callTimeout is stopped on the server (a break), and its one connection answers at once', async () => {
    const db = await open({ statementTimeoutMs: 500 });
    // Minutes of work for the server. A PL/SQL sleep (DBMS_SESSION.SLEEP) would not do: it
    // ignores a break until it wakes.
    const slow =
      'SELECT COUNT(*) AS n FROM (SELECT LEVEL FROM DUAL CONNECT BY LEVEL <= 3000) a, (SELECT LEVEL FROM DUAL CONNECT BY LEVEL <= 3000) b, (SELECT LEVEL FROM DUAL CONNECT BY LEVEL <= 300) c';
    try {
      const startedAt = Date.now();
      await assert.rejects(db.execute(slow), SqlTimeoutError);
      await assert.rejects(
        db.transaction((tx) => tx.execute(slow)),
        SqlTimeoutError,
      );
      // The pool has one connection: a statement the server still ran would hold it.
      const { rows } = await db.execute('SELECT 1 AS n FROM DUAL');
      testMatch.same(rows, [{ N: 1 }]);
      assert.ok(Date.now() - startedAt < 4000);
    } finally {
      await db.close();
    }
  }, 30_000);
});

describe('settings out of range', () => {
  afterEach(() => {
    sqls.$testReset();
    config.$testReset();
  });

  test('[sql-t234] a time outside 0..2147483647 ms, a fraction or a negative count is refused in the options and at the config load', () => {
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
          SqlOracle.create('bad')
            .configure({ ...SQL, ...options })
            .attach(),
        testMatch.error({ code: 'leyyo.sql.invalid-options' }),
        JSON.stringify(options),
      );
      sqls.$testReset();
    }
    assert.ok(
      SqlOracle.create('edge')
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
            ...{ SQL_ORACLE_HOST: 'db', SQL_ORACLE_DATABASE: 'x', SQL_ORACLE_USER: 'x' },
            SQL_ORACLE_STATEMENT_TIMEOUT_MS: '2147483648',
          },
          'env',
        ),
      ],
    });
    assert.throws(() => config.get(SqlOracleConfig));
  });
});
