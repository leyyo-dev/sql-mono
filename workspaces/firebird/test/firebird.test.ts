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
  type SqlServerOptions,
} from '@leyyo/sql';
import { sqlSuite } from '@leyyo/sql-testing';
import { SqlFirebird, SqlFirebirdConfig, type SqlFirebirdOptions } from '@leyyo/sql-firebird';
import type { Transaction } from 'node-firebird';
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
