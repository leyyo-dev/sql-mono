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
  sqls,
  type SqlServerOptions,
} from '@leyyo/sql';
import { sqlSuite } from '@leyyo/sql/testing';
import { SQL_MSSQL_CONFIG, SqlMssql, SqlMssqlConfig } from '@leyyo/sql-mssql';

// Runs against a real server when SQL_MSSQL_HOST is set, with the other SQL_MSSQL_* keys of its
// config; skipped otherwise.
const isSet = testTool.envOf('SQL_MSSQL')['host'] !== undefined;

const SQL: SqlServerOptions = { host: 'localhost', database: 'x', user: 'x', password: 'x' };

describe.skipIf(!isSet)('[2] MSSQL server', () => {
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  sqlSuite(2, {
    // The suite names its connections; the values come from the loaded config.
    attach: (name) =>
      SqlMssql.create(name)
        .configure(config.get(SqlMssqlConfig))
        .native({ options: { trustServerCertificate: true } })
        .attach(),
    dialect: {
      create: (t) => `CREATE TABLE ${t} (id INT PRIMARY KEY, name NVARCHAR(100) NOT NULL UNIQUE)`,
      drop: (t) => `DROP TABLE ${t}`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES (@id, @name)`,
      selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
      rename: (t) => `UPDATE ${t} SET name = @name WHERE id = @id`,
      params: (id, name) => ({ id, name }),
      readOnly: 'unsupported',
    },
  });
});

describe('[3.1] error mapping', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  /** An error as mssql gives it. */
  const mssqlError = (fields: Record<string, unknown>, message = 'mssql failed'): Error =>
    Object.assign(new Error(message), fields);

  it('[3.1.1] maps the error numbers of the server', () => {
    const db = SqlMssql.create().configure(SQL).attach();
    const cases: [number, unknown][] = [
      [2627, SqlDuplicateError],
      [2601, SqlDuplicateError],
      [547, SqlIntegrityError],
      [515, SqlIntegrityError],
      [1205, SqlDeadlockError],
      [18456, SqlAuthenticationError],
      [1222, SqlTimeoutError],
      [102, SqlQueryError],
      [208, SqlQueryError],
      [2812, SqlQueryError],
      [50001, SqlRaisedError],
      [9002, SqlDatabaseError],
    ];
    for (const [num, cls] of cases) {
      expect(
        db.mapError(mssqlError({ number: num, code: 'EREQUEST' })),
        String(num),
      ).toBeInstanceOf(cls);
    }
  });

  it('[3.1.2] THROW keeps its message; a constraint keeps its name', () => {
    const db = SqlMssql.create().configure(SQL).attach();
    const raised = db.mapError(mssqlError({ number: 50001 }, 'stock is too low'), 'order');
    expect(raised).toBeInstanceOf(SqlRaisedError);
    expect(raised.message).toBe('stock is too low');
    const unique = db.mapError(
      mssqlError(
        { number: 2627 },
        "Violation of UNIQUE KEY constraint 'uq_name'. Cannot insert duplicate key in object 'dbo.users'.",
      ),
    );
    expect(unique.params).toMatchObject({ constraint: 'uq_name' });
    const index = db.mapError(
      mssqlError(
        { number: 2601 },
        "Cannot insert duplicate key row in object 'dbo.users' with unique index 'ix_name'.",
      ),
    );
    expect(index.params).toMatchObject({ constraint: 'ix_name' });
  });

  it('[3.1.3] login and connection errors of mssql', () => {
    const db = SqlMssql.create().configure(SQL).attach();
    expect(db.mapError(mssqlError({ code: 'ELOGIN' }))).toBeInstanceOf(SqlAuthenticationError);
    expect(db.mapError(mssqlError({ code: 'ESOCKET' }))).toBeInstanceOf(SqlUnavailableError);
    expect(db.mapError(mssqlError({ code: 'ETIMEOUT' }))).toBeInstanceOf(SqlUnavailableError);
    expect(db.mapError(mssqlError({ code: 'ETIMEOUT', name: 'RequestError' }))).toBeInstanceOf(
      SqlTimeoutError,
    );
  });

  it('[3.1.4] a server that cannot be reached stops connect', async () => {
    const db = SqlMssql.create()
      .configure({ ...SQL, host: '127.0.0.1', port: 1, connectTimeoutMs: 1000 })
      .attach();
    await expect(db.connect()).rejects.toThrow(SqlUnavailableError);
    expect(db.isConnected).toBe(false);
  });

  it('[3.1.5] a taken key is SqlDuplicateError (409); the other constraints are SqlIntegrityError (422)', () => {
    const db = SqlMssql.create().configure(SQL).attach();
    const map = (num: number): unknown =>
      db.mapError(mssqlError({ number: num, code: 'EREQUEST' }));
    for (const num of [2627, 2601]) {
      expect(map(num), String(num)).toBeInstanceOf(SqlDuplicateError);
    }
    for (const num of [547, 515]) {
      expect(map(num), String(num)).toBeInstanceOf(SqlIntegrityError);
    }
  });

  it('[3.1.6] the connection fields are sealed (dsr.9.1); the tuning ones are not', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(SqlMssqlConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['host', 'port', 'database', 'user', 'password', 'ssl']) {
      expect(isSealed(field), field).toBe(true);
    }
    expect(isSealed('connectTimeoutMs')).toBe(false);
  });
});

describe.skipIf(!isSet)('[4.1] positional parameters', () => {
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  afterEach(() => {
    sqls.$testReset();
  });

  it('[4.1.1] an array binds @p0, @p1, ...', async () => {
    const db = SqlMssql.create()
      .configure(SQL_MSSQL_CONFIG)
      .native({ options: { trustServerCertificate: true } })
      .attach();
    await db.connect();
    try {
      const result = await db.execute<{ total: number }>('SELECT @p0 + @p1 AS total', [2, 3]);
      expect(result.rows).toEqual([{ total: 5 }]);
    } finally {
      await db.close();
    }
  });
});

describe.skipIf(!isSet)('[4.2] streams', () => {
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  afterEach(() => {
    sqls.$testReset();
  });

  it('[4.2.1] a slow reader gets every row and no error after the last', async () => {
    const db = SqlMssql.create()
      .configure(SQL_MSSQL_CONFIG)
      .native({ options: { trustServerCertificate: true } })
      .attach();
    await db.connect();
    try {
      const rows: unknown[] = [];
      for await (const row of db.stream('SELECT 1 AS id UNION ALL SELECT 2 UNION ALL SELECT 3')) {
        rows.push(row);
        // Behind the request: it is done before the reader takes the next row.
        await testTool.settle(50);
      }
      expect(rows).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }]);
    } finally {
      await db.close();
    }
  });
});
