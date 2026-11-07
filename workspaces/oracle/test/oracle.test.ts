import { afterEach, describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlConstraintError,
  SqlDatabaseError,
  SqlDeadlockError,
  SqlQueryError,
  SqlRaisedError,
  SqlUnavailableError,
  sqls,
} from '@leyyo/sql';
import { sqlSuite } from '@leyyo/sql/testing';
import { OracleDatabase, type OracleSqlOptions } from '@leyyo/sql-oracle';

// Runs against a real server when ORACLE_URL is set (oracle://user:password@host:port/service),
// in thin mode, or in thick mode when ORACLE_CLIENT_DIR names the folder of Instant Client;
// skipped otherwise.
const url = process.env['ORACLE_URL'];
const clientDir = process.env['ORACLE_CLIENT_DIR'];

/** The options of `.sql(...)` from a connection URL. */
function optionsOf(value: string): OracleSqlOptions {
  const parsed = new URL(value);
  return {
    host: parsed.hostname,
    ...(parsed.port === '' ? {} : { port: Number(parsed.port) }),
    database: parsed.pathname.slice(1),
    user: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
  };
}

const SQL: OracleSqlOptions = { host: 'localhost', database: 'xe', user: 'x', password: 'x' };

describe.skipIf(url === undefined)('[2] Oracle server', () => {
  sqlSuite(2, {
    attach: (name) => {
      const setup = OracleDatabase.create(name).sql(optionsOf(url ?? ''));
      return (
        clientDir === undefined ? setup : setup.instantClient({ libDir: clientDir })
      ).attach();
    },
    dialect: {
      create: (t) =>
        `CREATE TABLE ${t} (id NUMBER PRIMARY KEY, name VARCHAR2(100) NOT NULL UNIQUE)`,
      drop: (t) => `DROP TABLE ${t} PURGE`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES (:id, :name)`,
      selectAll: (t) => `SELECT id AS "id", name AS "name" FROM ${t} ORDER BY id`,
      rename: (t) => `UPDATE ${t} SET name = :name WHERE id = :id`,
      params: (id, name) => ({ id, name }),
    },
  });
});

describe('[3.1] error mapping', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  /** An error as oracledb gives it. */
  const oracleError = (fields: Record<string, unknown>, message = 'oracle failed'): Error =>
    Object.assign(new Error(message), fields);

  it('[3.1.1] maps the error numbers of Oracle', () => {
    const db = OracleDatabase.create().sql(SQL).attach();
    const cases: [number, unknown][] = [
      [1, SqlConstraintError],
      [2291, SqlConstraintError],
      [1400, SqlConstraintError],
      [60, SqlDeadlockError],
      [8177, SqlDeadlockError],
      [1017, SqlAuthenticationError],
      [28000, SqlAuthenticationError],
      [3113, SqlUnavailableError],
      [12541, SqlUnavailableError],
      [900, SqlQueryError],
      [904, SqlQueryError],
      [942, SqlQueryError],
      [20001, SqlRaisedError],
      [600, SqlDatabaseError],
    ];
    for (const [errorNum, cls] of cases) {
      expect(db.mapError(oracleError({ errorNum })), String(errorNum)).toBeInstanceOf(cls);
    }
  });

  it('[3.1.2] RAISE_APPLICATION_ERROR keeps its own message; a constraint keeps its name', () => {
    const db = OracleDatabase.create().sql(SQL).attach();
    const raised = db.mapError(
      oracleError({ errorNum: 20001 }, 'ORA-20001: stock is too low\nORA-06512: at line 1'),
      'order',
    );
    expect(raised).toBeInstanceOf(SqlRaisedError);
    expect(raised.message).toBe('stock is too low');
    const unique = db.mapError(
      oracleError({ errorNum: 1 }, 'ORA-00001: unique constraint (APP.UQ_NAME) violated'),
    );
    expect(unique.params).toMatchObject({ constraint: 'UQ_NAME' });
  });

  it('[3.1.3] errors of oracledb itself, by their code', () => {
    const db = OracleDatabase.create().sql(SQL).attach();
    expect(db.mapError(oracleError({ code: 'NJS-503' }))).toBeInstanceOf(SqlUnavailableError);
    expect(db.mapError(oracleError({ code: 'DPI-1080' }))).toBeInstanceOf(SqlUnavailableError);
    expect(db.mapError(oracleError({}, 'ORA-12541: Cannot connect. No listener'))).toBeInstanceOf(
      SqlUnavailableError,
    );
  });

  it('[3.1.4] needs a host and a service, or a connect string', () => {
    const missing = (): unknown =>
      OracleDatabase.create().sql({ user: 'x', password: 'x' }).attach();
    expect(missing).toThrow(DeveloperError);
    const db = OracleDatabase.create()
      .sql({ user: 'x', password: 'x' })
      .oracle({ connectString: 'db.example.com/orclpdb' })
      .attach();
    expect(db.name).toBe('default');
  });

  it('[3.1.5] a server that cannot be reached stops connect', async () => {
    const db = OracleDatabase.create()
      .sql({ ...SQL, host: '127.0.0.1', port: 1, connectTimeoutMs: 1000 })
      .attach();
    await expect(db.connect()).rejects.toThrow(SqlUnavailableError);
    expect(db.isConnected).toBe(false);
  });

  it('[3.1.6] a unique index the rows already break is a constraint error without a name', () => {
    const db = OracleDatabase.create().sql(SQL).attach();
    const duplicate = db.mapError(
      oracleError(
        { errorNum: 1452, code: 'ORA-01452' },
        'ORA-01452: cannot CREATE UNIQUE INDEX; duplicate keys found\n' +
          'Help: https://docs.oracle.com/error-help/db/ora-01452/',
      ),
    );
    expect(duplicate).toBeInstanceOf(SqlConstraintError);
    expect(duplicate.params['constraint']).toBeUndefined();
  });
});
