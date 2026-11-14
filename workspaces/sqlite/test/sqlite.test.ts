import { afterEach, describe, expect, it } from 'vitest';
import { config } from '@leyyo/core';
import { SqlHost, SqlRaisedError, sqls, SqlTimeoutError, SqlUnavailableError } from '@leyyo/sql';
import { sqlSuite } from '@leyyo/sql/testing';
import { SQL_SQLITE_CONFIG, SqlSqlite } from '@leyyo/sql-sqlite';

// SQLite runs in memory, so the shared suite always runs.
sqlSuite(2, {
  attach: (name) => SqlSqlite.create(name).configure({ file: ':memory:' }).attach(),
  dialect: {
    create: (t) => `CREATE TABLE ${t} (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)`,
    drop: (t) => `DROP TABLE ${t}`,
    insert: (t) => `INSERT INTO ${t} (id, name) VALUES (?, ?)`,
    selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
    rename: (t) => `UPDATE ${t} SET name = ?2 WHERE id = ?1`,
    params: (id, name) => [id, name],
    readOnly: 'refuses-writes',
  },
});

describe('[3.1] SQLite', () => {
  afterEach(() => {
    sqls.$testReset();
    config.$testReset();
  });

  it('[3.1.1] takes named parameters', async () => {
    const db = SqlSqlite.create('named').configure({ file: ':memory:' }).attach();
    await db.connect();
    const result = await db.execute<{ total: number }>('SELECT :a + :b AS total', { a: 1, b: 2 });
    expect(result.rows).toEqual([{ total: 3 }]);
    await db.close();
  });

  it('[3.1.2] RAISE in a trigger is SqlRaisedError with its message', async () => {
    const db = SqlSqlite.create('raised').configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (n INTEGER)');
    await db.execute(
      "CREATE TRIGGER t_check BEFORE INSERT ON t WHEN NEW.n < 0 BEGIN SELECT RAISE(ABORT, 'n is negative'); END",
    );
    const error = await db.execute('INSERT INTO t (n) VALUES (?)', [-1]).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(SqlRaisedError);
    expect((error as SqlRaisedError).message).toBe('n is negative');
    await db.close();
  });

  it('[3.1.3] reads SQL_SQLITE_* through its config at bootstrap', async () => {
    const db = SqlSqlite.create().configure(SQL_SQLITE_CONFIG).attach();
    const reports = SqlSqlite.create('reports').configure(SQL_SQLITE_CONFIG).attach();
    const values: Record<string, string> = {
      SQL_SQLITE_FILE: ':memory:',
      SQL_SQLITE_REPORTS_FILE: ':memory:',
      SQL_SQLITE_REPORTS_IS_READ_ONLY: 'true',
    };
    config.load({
      sources: [{ name: 'env', keys: () => Object.keys(values), get: (key) => values[key] }],
    });
    const host = new SqlHost();
    await host.connect();
    expect((await db.execute<{ one: number }>('SELECT 1 AS one')).rows).toEqual([{ one: 1 }]);
    expect(reports.isConnected).toBe(true);
    await host.close();
  });

  it('[3.1.4] a statement outside waits for the transaction holding the connection', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const running = db
      .transaction(async (tx) => {
        await tx.execute('INSERT INTO t (id) VALUES (1)');
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new SqlRaisedError('stop');
      })
      .catch((e: unknown) => e);
    const outside = db.execute('INSERT INTO t (id) VALUES (2)');
    expect(await running).toBeInstanceOf(SqlRaisedError);
    await outside;
    expect((await db.execute<{ id: number }>('SELECT id FROM t')).rows).toEqual([{ id: 2 }]);
    await db.close();
  });

  it('[3.1.5] a lease holds the connection until it is released, once', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const lease = await db.lease();
    expect(lease.native).toBe(db.native);
    lease.native.exec('BEGIN');
    const outside = db.execute('INSERT INTO t (id) VALUES (2)');
    lease.native.exec('INSERT INTO t (id) VALUES (1)');
    lease.native.exec('ROLLBACK');
    lease.release();
    lease.release();
    await outside;
    expect((await db.execute<{ id: number }>('SELECT id FROM t')).rows).toEqual([{ id: 2 }]);
    await db.close();
    await expect(db.lease()).rejects.toMatchObject({ code: 'leyyo.sql.not-open' });
  });

  it('[3.1.6] a statement of the connection inside its own transaction is a developer error', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const failed = await db
      .transaction(async (tx) => {
        await tx.execute('INSERT INTO t (id) VALUES (1)');
        // Waited for the transaction, which waits for it: it would never settle.
        await db.execute('INSERT INTO t (id) VALUES (2)');
      })
      .catch((e: unknown) => e);
    expect(failed).toMatchObject({ code: 'leyyo.sql.sqlite.statement-in-transaction' });
    expect((await db.execute<{ id: number }>('SELECT id FROM t')).rows).toEqual([]);
    await db.close();
  });

  it('[3.1.7] a busy or locked database is a timeout of the statement, not a lost connection', () => {
    const db = SqlSqlite.create('busy').configure({ file: ':memory:' }).attach();
    const sqliteError = (errcode: number): Error =>
      Object.assign(new Error('database is locked'), { errcode });
    expect(db.mapError(sqliteError(5))).toBeInstanceOf(SqlTimeoutError);
    expect(db.mapError(sqliteError(6))).toBeInstanceOf(SqlTimeoutError);
    expect(db.mapError(sqliteError(14))).toBeInstanceOf(SqlUnavailableError);
  });
});
