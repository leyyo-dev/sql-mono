import { afterEach, beforeAll, describe, expect, it } from 'vitest';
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
  sqls,
} from '@leyyo/sql';
import { sqlSuite } from '@leyyo/sql/testing';
import { SqlOracle, SqlOracleConfig, type SqlOracleOptions } from '@leyyo/sql-oracle';

// Runs against a real server when SQL_ORACLE_HOST or SQL_ORACLE_CONNECT_STRING is set, with the
// other SQL_ORACLE_* keys of its config: in thin mode, or in thick mode when SQL_ORACLE_LIB_DIR
// names the folder of Instant Client; skipped otherwise.
const isSet =
  testTool.envOf('SQL_ORACLE')['host'] !== undefined ||
  testTool.envOf('SQL_ORACLE')['connectString'] !== undefined;

const SQL: SqlOracleOptions = { host: 'localhost', database: 'xe', user: 'x', password: 'x' };

describe.skipIf(!isSet)('[2] Oracle server', () => {
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  sqlSuite(2, {
    // The suite names its connections; the values come from the loaded config.
    attach: (name) => SqlOracle.create(name).configure(config.get(SqlOracleConfig)).attach(),
    dialect: {
      create: (t) =>
        `CREATE TABLE ${t} (id NUMBER PRIMARY KEY, name VARCHAR2(100) NOT NULL UNIQUE)`,
      drop: (t) => `DROP TABLE ${t} PURGE`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES (:id, :name)`,
      selectAll: (t) => `SELECT id AS "id", name AS "name" FROM ${t} ORDER BY id`,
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

  /** An error as oracledb gives it. */
  const oracleError = (fields: Record<string, unknown>, message = 'oracle failed'): Error =>
    Object.assign(new Error(message), fields);

  it('[3.1.1] maps the error numbers of Oracle', () => {
    const db = SqlOracle.create().configure(SQL).attach();
    const cases: [number, unknown][] = [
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
      expect(db.mapError(oracleError({ errorNum })), String(errorNum)).toBeInstanceOf(cls);
    }
  });

  it('[3.1.2] RAISE_APPLICATION_ERROR keeps its own message; a constraint keeps its name', () => {
    const db = SqlOracle.create().configure(SQL).attach();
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
    const db = SqlOracle.create().configure(SQL).attach();
    expect(db.mapError(oracleError({ code: 'NJS-503' }))).toBeInstanceOf(SqlUnavailableError);
    expect(db.mapError(oracleError({ code: 'DPI-1080' }))).toBeInstanceOf(SqlUnavailableError);
    expect(db.mapError(oracleError({ code: 'DPI-1067' }))).toBeInstanceOf(SqlTimeoutError);
    expect(db.mapError(oracleError({ code: 'ECONNRESET' }))).toBeInstanceOf(SqlUnavailableError);
    expect(db.mapError(oracleError({}, 'ORA-12541: Cannot connect. No listener'))).toBeInstanceOf(
      SqlUnavailableError,
    );
  });

  it('[3.1.4] needs a host and a service, or a connect string', async () => {
    const missing = SqlOracle.create().configure({ user: 'x', password: 'x' }).attach();
    await expect(missing.connect()).rejects.toThrow(DeveloperError);
    sqls.$testReset();
    const db = SqlOracle.create()
      .configure({ user: 'x', password: 'x', connectString: '127.0.0.1:1/x' })
      .attach();
    // Nothing listens there: the connect string is taken, and only the server is missing.
    const error = await testTool.rejectionOf(db.connect());
    expect(error).toBeDefined();
    expect(error).not.toBeInstanceOf(DeveloperError);
  });

  it('[3.1.5] a server that cannot be reached stops connect', async () => {
    const db = SqlOracle.create()
      .configure({ ...SQL, host: '127.0.0.1', port: 1, connectTimeoutMs: 1000 })
      .attach();
    await expect(db.connect()).rejects.toThrow(SqlUnavailableError);
    expect(db.isConnected).toBe(false);
  });

  it('[3.1.6] a unique index the rows already break is a constraint error without a name', () => {
    const db = SqlOracle.create().configure(SQL).attach();
    const duplicate = db.mapError(
      oracleError(
        { errorNum: 1452, code: 'ORA-01452' },
        'ORA-01452: cannot CREATE UNIQUE INDEX; duplicate keys found\n' +
          'Help: https://docs.oracle.com/error-help/db/ora-01452/',
      ),
    );
    expect(duplicate).toBeInstanceOf(SqlDuplicateError);
    expect(duplicate.params['constraint']).toBeUndefined();
  });

  it('[3.1.7] thick mode: a lost contact, and a code with an unknown number, are unavailable', () => {
    const db = SqlOracle.create().configure(SQL).attach();
    const lost = oracleError(
      { errorNum: 12547, code: 'NJS-500' },
      'NJS-500: connection to Oracle Database was closed or broken',
    );
    expect(db.mapError(lost)).toBeInstanceOf(SqlUnavailableError);
    expect(db.mapError(oracleError({ errorNum: 99999, code: 'NJS-503' }))).toBeInstanceOf(
      SqlUnavailableError,
    );
  });

  it('[3.1.8] a taken key is SqlDuplicateError (409); the other constraints are SqlIntegrityError (422)', () => {
    const db = SqlOracle.create().configure(SQL).attach();
    for (const errorNum of [1, 1452]) {
      expect(db.mapError(oracleError({ errorNum })), String(errorNum)).toBeInstanceOf(
        SqlDuplicateError,
      );
    }
    for (const errorNum of [2290, 2291, 2292, 1400, 1407]) {
      expect(db.mapError(oracleError({ errorNum })), String(errorNum)).toBeInstanceOf(
        SqlIntegrityError,
      );
    }
  });

  it('[3.1.9] the connection fields are sealed (dsr.9.1); the tuning ones are not', () => {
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
    ]) {
      expect(isSealed(field), field).toBe(true);
    }
    expect(isSealed('statementTimeoutMs')).toBe(false);
  });
});
