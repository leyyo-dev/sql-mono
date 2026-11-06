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
import { MssqlDatabase } from '@leyyo/sql-mssql';

// Runs against a real server when MSSQL_URL is set (mssql://user:password@host:port/database);
// skipped otherwise. The server's certificate is trusted, as a local container has its own.
const url = process.env['MSSQL_URL'];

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

describe.skipIf(url === undefined)('[2] MSSQL server', () => {
  sqlSuite(2, {
    attach: (name) =>
      MssqlDatabase.create(name)
        .sql(optionsOf(url ?? ''))
        .mssql({ options: { trustServerCertificate: true } })
        .attach(),
    dialect: {
      create: (t) => `CREATE TABLE ${t} (id INT PRIMARY KEY, name NVARCHAR(100) NOT NULL UNIQUE)`,
      drop: (t) => `DROP TABLE ${t}`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES (@id, @name)`,
      selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
      rename: (t) => `UPDATE ${t} SET name = @name WHERE id = @id`,
      params: (id, name) => ({ id, name }),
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
    const db = MssqlDatabase.create().sql(SQL).attach();
    const cases: [number, unknown][] = [
      [2627, SqlConstraintError],
      [2601, SqlConstraintError],
      [547, SqlConstraintError],
      [515, SqlConstraintError],
      [1205, SqlDeadlockError],
      [18456, SqlAuthenticationError],
      [1222, SqlUnavailableError],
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
    const db = MssqlDatabase.create().sql(SQL).attach();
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
    const db = MssqlDatabase.create().sql(SQL).attach();
    expect(db.mapError(mssqlError({ code: 'ELOGIN' }))).toBeInstanceOf(SqlAuthenticationError);
    expect(db.mapError(mssqlError({ code: 'ESOCKET' }))).toBeInstanceOf(SqlUnavailableError);
    expect(db.mapError(mssqlError({ code: 'ETIMEOUT' }))).toBeInstanceOf(SqlUnavailableError);
  });

  it('[3.1.4] a server that cannot be reached stops connect', async () => {
    const db = MssqlDatabase.create()
      .sql({ ...SQL, host: '127.0.0.1', port: 1, connectTimeoutMs: 1000 })
      .attach();
    await expect(db.connect()).rejects.toThrow(SqlUnavailableError);
    expect(db.isConnected).toBe(false);
  });
});

describe.skipIf(url === undefined)('[4.1] positional parameters', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  it('[4.1.1] an array binds @p0, @p1, ...', async () => {
    const db = MssqlDatabase.create('positional')
      .sql(optionsOf(url ?? ''))
      .mssql({ options: { trustServerCertificate: true } })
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
