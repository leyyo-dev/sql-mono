import { afterAll, afterEach, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, envSource } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  SqlAuthenticationError,
  SqlDatabaseError,
  SqlDeadlockError,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlQueryError,
  SqlQuotaError,
  SqlRaisedError,
  SqlTimeoutError,
  SqlUnavailableError,
  sqls,
  type SqlNativeTransaction,
  type SqlServerOptions,
} from '@leyyo/sql';
import { sqlSuite } from '@leyyo/sql-testing';
import { SqlFirebird, SqlFirebirdConfig, type SqlFirebirdOptions } from '@leyyo/sql-firebird';
import { Readable } from 'node:stream';
import type { ConnectionPool, Transaction } from 'node-firebird';
import { vitestKit } from '@leyyo/test/vitest';

// Runs against a real server when SQL_FIREBIRD_HOST is set, with the other SQL_FIREBIRD_* keys of
// its config; skipped otherwise.
const isSet = testTool.envOf('SQL_FIREBIRD')['host'] !== undefined;

const SQL: SqlServerOptions = { host: 'localhost', database: 'x', user: 'x', password: 'x' };

/** The connection keys of the loaded config, as options to spread. */
const serverOf = (): SqlFirebirdOptions => {
  const { host, port, database, user, password } = config.get(SqlFirebirdConfig);
  return { host, port, database, user, password };
};

/** An error as node-firebird gives it: the first code of the status vector and its parameters. */
const fbError = (message: string, gdscode?: number, gdsparams?: unknown[]): Error =>
  Object.assign(new Error(message), {
    ...(gdscode === undefined ? {} : { gdscode }),
    ...(gdsparams === undefined ? {} : { gdsparams }),
  });

describe.skipIf(!isSet)('Firebird server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-firebird',
    target: 'Firebird 5 (firebirdsql/firebird:5)',
    kind: 'container',
  });
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  sqlSuite(2, {
    // The suite names its connections; the values come from the loaded config.
    attach: (name, uniques) =>
      SqlFirebird.create(name)
        .configure(config.get(SqlFirebirdConfig))
        .uniques(uniques ?? {})
        .attach(),
    attachPool: (name, poolMax) =>
      SqlFirebird.create(name)
        .configure(
          Object.assign({}, config.get(SqlFirebirdConfig), {
            pool: { max: poolMax, acquireTimeoutMs: 10_000 },
          }),
        )
        .attach(),
    insertNative: (native, t, id, name) =>
      (native as Transaction).queryAsync(`INSERT INTO ${t} (id, name) VALUES (?, ?)`, [id, name]),
    dialect: {
      create: (t) =>
        `CREATE TABLE ${t} (id INTEGER NOT NULL PRIMARY KEY, name VARCHAR(100) NOT NULL UNIQUE)`,
      drop: (t) => `DROP TABLE ${t}`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES (:id, :name)`,
      // Unquoted names come back in capitals, as in Oracle.
      selectAll: (t) => `SELECT id AS "id", name AS "name" FROM ${t} ORDER BY id`,
      rename: (t) => `UPDATE ${t} SET name = :name WHERE id = :id`,
      params: (id, name) => ({ id, name }),
      readOnly: 'refuses-writes',
      // `Problematic key value is ("NAME" = ...)` names the columns; the code names the table.
      fields: 'reported',
    },
  });
});

describe.skipIf(!isSet)('Firebird statements', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-firebird',
    target: 'Firebird 5 (firebirdsql/firebird:5)',
    kind: 'container',
  });
  const suffix = `${String(process.pid)}_${String(Date.now())}`;
  const table = `leyyo_fb_${suffix}`;
  let db: SqlFirebird;

  beforeAll(async () => {
    config.load({ sources: [envSource()] });
    db = SqlFirebird.create(`extra-${suffix.replace('_', '-')}`)
      .configure(config.get(SqlFirebirdConfig))
      .attach();
    await db.connect();
    await db.execute(
      `CREATE TABLE ${table} (id INTEGER NOT NULL PRIMARY KEY, name VARCHAR(100) NOT NULL)`,
    );
    await db.execute(`CREATE EXCEPTION ${table}_e 'out of stock'`);
  });

  afterAll(async () => {
    if (db.isConnected) {
      await db.execute(`DROP EXCEPTION ${table}_e`).catch(() => undefined);
      await db.execute(`DROP TABLE ${table}`);
      await db.close();
    }
    sqls.$testReset();
  });

  test('[sql-t403] :name parameters from an object, ? from an array; RETURNING gives its row, no insertId', async () => {
    const named = await db.execute<{ ID: number }>(
      `INSERT INTO ${table} (id, name) VALUES (:id, :name) RETURNING id`,
      { id: 1, name: 'one' },
    );
    testMatch.same(named.rows, [{ ID: 1 }]);
    assert.equal(named.affected, 1);
    assert.equal(named.insertId, undefined);
    await db.execute(`INSERT INTO ${table} (id, name) VALUES (?, ?)`, [2, 'two']);
    const read = await db.execute<{ name: string }>(
      `SELECT name AS "name" FROM ${table} WHERE id = :id`,
      { id: 2 },
    );
    testMatch.same(read.rows, [{ name: 'two' }]);
    assert.equal(read.affected, 0);
    // an EXECUTE BLOCK run with an array keeps its :variables
    const block = await db.execute<{ N: number }>(
      'EXECUTE BLOCK RETURNS (n INTEGER) AS BEGIN n = 1; n = :n + 1; SUSPEND; END',
      [],
    );
    testMatch.same(block.rows, [{ N: 2 }]);
  });

  test('[sql-t404] an EXCEPTION keeps its message; a statement past its timeout is SqlTimeoutError', async () => {
    const raised = await testTool.rejectionOf(
      db.execute(`EXECUTE BLOCK AS BEGIN EXCEPTION ${table}_e 'stock is too low, again'; END`),
    );
    assert.ok(raised instanceof SqlRaisedError);
    assert.equal(raised.message, 'stock is too low, again');
    const plain = await testTool.rejectionOf(
      db.execute(`EXECUTE BLOCK AS BEGIN EXCEPTION ${table}_e; END`),
    );
    assert.ok(plain instanceof SqlRaisedError);
    assert.equal(plain.message, 'out of stock');
    const quick = SqlFirebird.create(`quick-${suffix.replace('_', '-')}`)
      .configure({ ...serverOf(), statementTimeoutMs: 200 })
      .attach();
    try {
      await quick.connect();
      const late = await testTool.rejectionOf(
        quick.execute(
          'EXECUTE BLOCK AS DECLARE i INTEGER = 0; BEGIN WHILE (i < 2000000000) DO i = i + 1; END',
        ),
      );
      assert.ok(late instanceof SqlTimeoutError, String(late));
      // the connection serves again
      await quick.ping();
    } finally {
      await quick.close();
    }
  });

  test('[sql-t405] a batch binds :name sets; every isolation level and a read-only transaction run', async () => {
    const batch = await db.batch(`INSERT INTO ${table} (id, name) VALUES (:id, :name)`, [
      { id: 10, name: 'ten' },
      { id: 11, name: 'eleven' },
    ]);
    assert.equal(batch.affected, 2);
    for (const isolation of [
      'read-uncommitted',
      'read-committed',
      'repeatable-read',
      'serializable',
    ] as const) {
      const count = await db.transaction(
        async (tx) =>
          (await tx.execute<{ n: number }>(`SELECT COUNT(*) AS "n" FROM ${table}`)).rows[0]?.n,
        { isolation },
      );
      assert.equal(count, 4, isolation);
    }
    const read = await db.transaction(
      async (tx) => (await tx.execute(`SELECT id FROM ${table}`)).rows.length,
      { isReadOnly: true, isolation: 'repeatable-read' },
    );
    assert.equal(read, 4);
  });

  test('[sql-t406] ssl: true connects with wire encryption required; a wrong password is SqlAuthenticationError; a closed port SqlUnavailableError', async () => {
    const options = serverOf();
    const encrypted = SqlFirebird.create(`crypt-${suffix.replace('_', '-')}`)
      .configure({ ...options, ssl: true })
      .attach();
    try {
      await encrypted.connect();
      await encrypted.ping();
    } finally {
      await encrypted.close();
    }
    const wrong = SqlFirebird.create(`wrong-${suffix.replace('_', '-')}`)
      .configure({ ...options, password: 'not-the-password' })
      .attach();
    const denied = await testTool.rejectionOf(wrong.connect());
    assert.ok(denied instanceof SqlAuthenticationError, String(denied));
    const closed = SqlFirebird.create(`closed-${suffix.replace('_', '-')}`)
      .configure({ ...options, host: '127.0.0.1', port: 1 })
      .attach();
    const down = await testTool.rejectionOf(closed.connect());
    assert.ok(down instanceof SqlUnavailableError, String(down));
    testMatch.like(down.params, { driver: 'firebird', op: 'connect' });
  });

  test('[sql-t451] schema statements run at once from two connections all take effect, each tried again when Firebird refuses it', async () => {
    const other = SqlFirebird.create(`other-${suffix.replace('_', '-')}`)
      .configure(config.get(SqlFirebirdConfig))
      .attach();
    await other.connect();
    const names = [0, 1, 2, 3, 4, 5].map((i) => `${table}_c${String(i)}`);
    try {
      // Firebird refuses a schema change made while another transaction changes the schema, also
      // of another table: without the tries again about half of these fail (update conflict).
      await Promise.all(
        names.map((n, i) => (i % 2 === 0 ? db : other).execute(`CREATE TABLE ${n} (id INTEGER)`)),
      );
      const { rows } = await db.execute<{ N: number }>(
        `SELECT COUNT(*) AS N FROM RDB$RELATIONS WHERE RDB$RELATION_NAME STARTING WITH UPPER('${table}_c')`,
      );
      assert.equal(Number(rows[0]?.N), names.length);
      await Promise.all(names.map((n, i) => (i % 2 === 0 ? db : other).execute(`DROP TABLE ${n}`)));
    } finally {
      for (const n of names) {
        await db.execute(`DROP TABLE ${n}`).catch(() => undefined);
      }
      await other.close();
    }
  });
});

/** What a fake pool did, in order. */
type PoolCall = 'get' | 'begin' | 'query' | 'commit' | 'rollback' | 'detach' | 'destroy';

/**
 * A fake pool of node-firebird: every connection gives transactions whose statement fails with the
 * next of `failures.query` and whose commit and rollback fail with `failures.commit` and
 * `failures.rollback`, as long as there is one.
 */
const fakePool = (failures: {
  query?: (Error | undefined)[];
  commit?: (Error | undefined)[];
  rollback?: Error;
}): { native: object; calls: PoolCall[] } => {
  const calls: PoolCall[] = [];
  const step = (call: PoolCall, error: Error | undefined): Promise<void> => {
    calls.push(call);
    return error === undefined ? Promise.resolve() : Promise.reject(error);
  };
  const native = {
    getAsync: () => {
      calls.push('get');
      return Promise.resolve({
        connection: {
          _socket: {
            destroy: () => {
              calls.push('destroy');
            },
          },
        },
        transactionAsync: () => {
          calls.push('begin');
          return Promise.resolve({
            queryAsync: async () => {
              await step('query', failures.query?.shift());
              return { rows: [{ ID: 1 }] };
            },
            commitAsync: () => step('commit', failures.commit?.shift()),
            rollbackAsync: () => step('rollback', failures.rollback),
          });
        },
        detach: () => {
          calls.push('detach');
        },
        detachAsync: () => {
          calls.push('detach');
          return Promise.resolve();
        },
      });
    },
  };
  return { native, calls };
};

/** The protected `run` of the driver, on a fake pool; errors mapped as `execute` maps them. */
const runOn = async (db: SqlFirebird, native: object, sql: string): Promise<unknown> => {
  try {
    return await (
      db as unknown as { run(native: object, sql: string): Promise<{ rows: unknown[] }> }
    ).run(native, sql);
  } catch (e) {
    throw db.mapError(e);
  }
};

describe('a statement on its own', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  const conflict = (): Error =>
    fbError('deadlock, update conflicts with concurrent update', 335544336);
  const ONCE: PoolCall[] = ['get', 'begin', 'query', 'commit', 'detach'];
  const FAILED: PoolCall[] = ['get', 'begin', 'query', 'rollback', 'detach'];

  test('[sql-t452] runs in a transaction of its own; a failed statement or commit is rolled back, and a failed rollback drops the connection', async () => {
    const db = SqlFirebird.create().configure(SQL).attach();
    const fine = fakePool({});
    testMatch.like(await runOn(db, fine.native, 'SELECT 1 FROM RDB$DATABASE'), {
      rows: [{ ID: 1 }],
    });
    testMatch.same(fine.calls, ONCE);
    const wrong = fakePool({ query: [fbError('Token unknown', 335544569)] });
    await assert.rejects(runOn(db, wrong.native, 'SELEC 1'), SqlQueryError);
    testMatch.same(wrong.calls, FAILED);
    // node-firebird's own query leaves the transaction open here, on a connection of the pool.
    const late = fakePool({
      commit: [fbError('violation of FOREIGN KEY', 335544466, ['FK', 'T'])],
    });
    await assert.rejects(runOn(db, late.native, 'DELETE FROM t'), SqlIntegrityError);
    testMatch.same(late.calls, ['get', 'begin', 'query', 'commit', 'rollback', 'detach']);
    const broken = fakePool({
      query: [fbError('Token unknown', 335544569)],
      rollback: fbError('Error writing data to the connection', 335544727),
    });
    await assert.rejects(runOn(db, broken.native, 'SELEC 1'), SqlQueryError);
    testMatch.same(broken.calls, ['get', 'begin', 'query', 'rollback', 'destroy', 'detach']);
  });

  test('[sql-t453] a schema statement refused for a schema change at the same time is run again, four times at most; another statement or error once', async () => {
    const db = SqlFirebird.create().configure(SQL).attach();
    const twice = fakePool({ query: [conflict()], commit: [conflict()] });
    await runOn(db, twice.native, '-- the orders\n/* v2 */ CREATE TABLE orders (id INTEGER)');
    testMatch.same(twice.calls, [
      ...FAILED,
      ...['get', 'begin', 'query', 'commit', 'rollback', 'detach'],
      ...ONCE,
    ]);
    const always = fakePool({ query: [0, 1, 2, 3, 4, 5].map(conflict) });
    await assert.rejects(
      runOn(db, always.native, 'alter table orders add note varchar(10)'),
      SqlDeadlockError,
    );
    assert.equal(always.calls.filter((c) => c === 'query').length, 5);
    for (const sql of [
      'UPDATE orders SET note = NULL',
      "EXECUTE BLOCK AS BEGIN EXECUTE STATEMENT 'DROP TABLE orders'; END",
    ]) {
      const rows = fakePool({ query: [conflict()] });
      await assert.rejects(runOn(db, rows.native, sql), SqlDeadlockError);
      testMatch.same(rows.calls, FAILED);
    }
    // In use by another statement: waiting does not help.
    const used = fakePool({ query: [fbError('object TABLE "ORDERS" is in use', 335544453)] });
    await assert.rejects(runOn(db, used.native, 'DROP TABLE orders'));
    testMatch.same(used.calls, FAILED);
  });
});

describe('error mapping', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  test('[sql-t396] maps the codes of Firebird and of node-firebird', () => {
    const db = SqlFirebird.create().configure(SQL).attach();
    const cases: [Error, abstract new (...args: never[]) => object][] = [
      [fbError('violation of PRIMARY or UNIQUE KEY', 335544665, ['PK', 'T']), SqlDuplicateError],
      [fbError('attempt to store duplicate value', 335544349), SqlDuplicateError],
      [fbError('violation of FOREIGN KEY', 335544466, ['FK', 'T']), SqlIntegrityError],
      [fbError('violates CHECK constraint', 335544558, ['CK', 'T']), SqlIntegrityError],
      [fbError('validation error for column', 335544347), SqlIntegrityError],
      [fbError('deadlock, update conflicts', 335544336), SqlDeadlockError],
      [fbError('lock time-out on wait transaction', 335544510), SqlDeadlockError],
      [fbError('Your user name and password are not defined', 335544472), SqlAuthenticationError],
      [fbError('Operation was cancelled, Statement level timeout', 335544794), SqlTimeoutError],
      [fbError('Error reading data from the connection', 335544726), SqlUnavailableError],
      [fbError('connection shutdown', 335544856), SqlUnavailableError],
      [fbError('virtual memory exhausted', 335544430), SqlQuotaError],
      [fbError('Dynamic SQL Error, Token unknown', 335544569), SqlQueryError],
      [fbError('Arithmetic exception', 335544321), SqlQueryError],
      [fbError('Attempted update during read-only transaction', 335544361), SqlQueryError],
      [fbError('Exception 1, E, boom', 335544517, [1]), SqlRaisedError],
      [fbError('I/O error during "open" operation', 335544344), SqlDatabaseError],
      [Object.assign(new Error('queue'), { code: 'FIREBIRD_QUEUE_TIMEOUT' }), SqlTimeoutError],
      [Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }), SqlUnavailableError],
      [new Error('Connection is closed.'), SqlUnavailableError],
      [new Error('Connection timeout after 10000ms'), SqlUnavailableError],
      [new Error('Pool has been destroyed'), SqlUnavailableError],
    ];
    for (const [error, cls] of cases) {
      const mapped = db.mapError(error);
      assert.ok(mapped instanceof cls, error.message);
      testMatch.like(mapped.params, { connection: 'main', driver: 'firebird', op: 'execute' });
    }
  });

  test('[sql-t397] an EXCEPTION keeps its own message, without its number, name and line', () => {
    const db = SqlFirebird.create().configure(SQL).attach();
    const raised = db.mapError(
      fbError(
        'Exception 1, ORDERS_E, stock is too low, sorry, At procedure "SHIP" line: 3, col: 5',
        335544517,
        [1],
      ),
    );
    assert.ok(raised instanceof SqlRaisedError);
    assert.equal(raised.message, 'stock is too low, sorry');
    const bare = db.mapError(fbError('Exception 2, ORDERS_E, out of stock', 335544848));
    assert.equal(bare.message, 'out of stock');
  });

  test('[sql-t398] a taken key names its constraint, table and columns, never the values; declared fields win', () => {
    const db = SqlFirebird.create()
      .configure(SQL)
      .uniques({ 'users.uq_users_code': ['code'] })
      .attach();
    const taken = db.mapError(
      fbError(
        'Violation of PRIMARY or UNIQUE KEY constraint UQ_USERS_EMAIL on table USERS, Problematic key value is ("ORG_ID" = 7, "Email" = \'a, "b" = c\')',
        335544665,
        ['UQ_USERS_EMAIL', 'USERS'],
      ),
    );
    assert.ok(taken instanceof SqlDuplicateError);
    testMatch.like(taken.params, { constraint: 'UQ_USERS_EMAIL', table: 'users' });
    testMatch.same(taken.fields, ['org_id', 'Email']);
    assert.ok(!JSON.stringify(taken.params).includes('a, '));
    const declared = db.mapError(
      fbError(
        'Violation of PRIMARY or UNIQUE KEY constraint UQ_USERS_CODE on table USERS, Problematic key value is ("CODE" = \'x\')',
        335544665,
        ['UQ_USERS_CODE', 'USERS'],
      ),
    );
    testMatch.same((declared as SqlDuplicateError).fields, ['code']);
    const notNull = db.mapError(
      fbError('Validation error for column "USERS"."NAME", value "*** null ***"', 335544347, [
        '"USERS"."NAME"',
        '*** null ***',
      ]),
    );
    assert.ok(notNull instanceof SqlIntegrityError);
    assert.equal(notNull.params['constraint'], undefined);
    const check = db.mapError(fbError('CHECK', 335544558, ['CK_AGE', 'USERS']));
    assert.equal(check.params['constraint'], 'CK_AGE');
  });

  test('[sql-t399] a connection that broke while a statement ran is ambiguous; a refused one is not', () => {
    const db = SqlFirebird.create().configure(SQL).attach();
    for (const error of [
      fbError('Error reading data from the connection', 335544726),
      fbError('Error writing data to the connection', 335544727),
      fbError('connection lost to database', 335544741),
      Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    ]) {
      assert.equal(db.mapError(error, 'commit').params['isAmbiguous'], true, error.message);
    }
    for (const error of [
      Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      fbError('violation of PRIMARY or UNIQUE KEY', 335544665, ['PK', 'T']),
      new Error('Connection is closed.'),
    ]) {
      assert.equal(db.mapError(error).params['isAmbiguous'], undefined, error.message);
    }
  });
});

describe('a connection that knows an outdated schema', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  test('[sql-t497] it is dropped, never given back to the pool, on every path that hears of it', async () => {
    const stale = (): Error =>
      Object.assign(new Error('table id 7529 is not defined'), { gdscode: 335544395 });
    /** A pool of one connection whose every statement, and its commit, answer `stale`. */
    const open = (): { pool: ConnectionPool; ends: string[] } => {
      const ends: string[] = [];
      const queryStream = (): Readable =>
        new Readable({
          objectMode: true,
          read() {
            this.destroy(stale());
          },
        });
      const tx = {
        queryAsync: () => Promise.reject(stale()),
        queryStream,
        commitAsync: () => Promise.reject(stale()),
        rollbackAsync: () => Promise.resolve(),
      };
      const db = {
        connection: { _pooled: true, _socket: { destroy: () => ends.push('dropped') } },
        transactionAsync: () => Promise.resolve(tx),
        queryStream,
        detach: () => ends.push('given back'),
        detachAsync: () => Promise.resolve(),
      };
      return { pool: { getAsync: () => Promise.resolve(db) } as unknown as ConnectionPool, ends };
    };
    const reach = SqlFirebird.create('stale')
      .configure({ host: 'localhost', database: 'd', user: 'u', password: 'p' })
      .attach() as unknown as {
      begin(pool: ConnectionPool, options: object): Promise<SqlNativeTransaction>;
      streamRows(pool: ConnectionPool, sql: string): AsyncIterable<unknown>;
    };
    const drain = async (rows: AsyncIterable<unknown>): Promise<void> => {
      const iterator = rows[Symbol.asyncIterator]();
      while ((await iterator.next()).done !== true);
    };
    const steps: Record<string, (tx: SqlNativeTransaction) => Promise<unknown>> = {
      run: (tx) => tx.run('SELECT 1'),
      stream: (tx) => drain(tx.stream?.('SELECT 1') ?? assert.fail('no stream')),
      commit: (tx) => tx.commit(),
    };
    for (const [name, step] of Object.entries(steps)) {
      const { pool, ends } = open();
      const tx = await reach.begin(pool, {});
      await assert.rejects(step(tx), name);
      await tx.rollback();
      testMatch.same(ends, ['dropped'], name);
    }
    const { pool, ends } = open();
    await assert.rejects(drain(reach.streamRows(pool, 'SELECT 1')));
    testMatch.same(ends, ['dropped']);
  });
});
