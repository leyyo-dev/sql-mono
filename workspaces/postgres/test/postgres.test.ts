import { afterEach, describe, expect, it } from 'vitest';
import {
  SqlAuthenticationError,
  SqlConstraintError,
  SqlDatabaseError,
  SqlDeadlockError,
  SqlQueryError,
  SqlRaisedError,
  SqlUnavailableError,
  sqls,
  type SqlServerOptions,
} from '@leyyo/sql';
import { sqlSuite } from '@leyyo/sql/testing';
import { PostgresDatabase } from '@leyyo/sql-postgres';

// Runs against a real server when POSTGRES_URL is set
// (postgres://user:password@host:port/database); skipped otherwise.
const url = process.env['POSTGRES_URL'];

/** The options of `.sql(...)` from a connection URL. */
function optionsOf(value: string): SqlServerOptions {
  const parsed = new URL(value);
  return {
    host: parsed.hostname,
    ...(parsed.port === '' ? {} : { port: Number(parsed.port) }),
    database: parsed.pathname.slice(1),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  };
}

const SQL: SqlServerOptions = { host: 'localhost', database: 'x', user: 'x', password: 'x' };

describe.skipIf(url === undefined)('[2] PostgreSQL server', () => {
  sqlSuite(2, {
    attach: (name) =>
      PostgresDatabase.create(name)
        .sql(optionsOf(url ?? ''))
        .attach(),
    dialect: {
      create: (t) => `CREATE TABLE ${t} (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)`,
      drop: (t) => `DROP TABLE ${t}`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES ($1, $2)`,
      selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
      rename: (t) => `UPDATE ${t} SET name = $2 WHERE id = $1`,
      params: (id, name) => [id, name],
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
    const db = PostgresDatabase.create().sql(SQL).attach();
    const cases: [string, unknown][] = [
      ['23505', SqlConstraintError],
      ['23503', SqlConstraintError],
      ['40P01', SqlDeadlockError],
      ['40001', SqlDeadlockError],
      ['28P01', SqlAuthenticationError],
      ['08006', SqlUnavailableError],
      ['57014', SqlUnavailableError],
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
    const db = PostgresDatabase.create().sql(SQL).attach();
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
    const db = PostgresDatabase.create().sql(SQL).attach();
    expect(db.mapError(pgError({ code: 'ECONNREFUSED' }))).toBeInstanceOf(SqlUnavailableError);
    expect(db.mapError(new Error('Connection terminated unexpectedly'))).toBeInstanceOf(
      SqlUnavailableError,
    );
  });

  it('[3.1.4] a server that cannot be reached stops connect', async () => {
    const db = PostgresDatabase.create()
      .sql({ ...SQL, host: '127.0.0.1', port: 1, connectTimeoutMs: 1000 })
      .attach();
    await expect(db.connect()).rejects.toThrow(SqlUnavailableError);
    expect(db.isConnected).toBe(false);
  });
});
