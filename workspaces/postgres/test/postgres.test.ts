import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { config, envSource } from '@leyyo/core';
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
import { SqlPostgres, SqlPostgresConfig } from '@leyyo/sql-postgres';

// Runs against a real server when SQL_POSTGRES_HOST is set, with the other SQL_POSTGRES_* keys of its
// config; skipped otherwise.
const isSet = process.env['SQL_POSTGRES_HOST'] !== undefined || process.env['PGHOST'] !== undefined;

const SQL: SqlServerOptions = { host: 'localhost', database: 'x', user: 'x', password: 'x' };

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
});
