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
import { MysqlDatabase } from '@leyyo/sql-mysql';

// Runs against a real server when MYSQL_URL is set (mysql://user:password@host:port/database);
// skipped otherwise.
const url = process.env['MYSQL_URL'];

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

describe.skipIf(url === undefined)('[2] MySQL server', () => {
  sqlSuite(2, {
    attach: (name) =>
      MysqlDatabase.create(name)
        .sql(optionsOf(url ?? ''))
        .attach(),
    dialect: {
      create: (t) => `CREATE TABLE ${t} (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL UNIQUE)`,
      drop: (t) => `DROP TABLE ${t}`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES (:id, :name)`,
      selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
      rename: (t) => `UPDATE ${t} SET name = :name WHERE id = :id`,
      params: (id, name) => ({ id, name }),
    },
  });
});

describe('[3.1] error mapping', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  /** An error as mysql2 gives it. */
  const mysqlError = (fields: Record<string, unknown>, message = 'mysql failed'): Error =>
    Object.assign(new Error(message), fields);

  it('[3.1.1] maps the error numbers of the server', () => {
    const db = MysqlDatabase.create().sql(SQL).attach();
    const cases: [number, unknown][] = [
      [1062, SqlConstraintError],
      [1452, SqlConstraintError],
      [1048, SqlConstraintError],
      [3819, SqlConstraintError],
      [1213, SqlDeadlockError],
      [1045, SqlAuthenticationError],
      [1040, SqlUnavailableError],
      [3024, SqlUnavailableError],
      [1064, SqlQueryError],
      [1146, SqlQueryError],
      [1054, SqlQueryError],
      [1105, SqlDatabaseError],
    ];
    for (const [errno, cls] of cases) {
      expect(db.mapError(mysqlError({ errno })), String(errno)).toBeInstanceOf(cls);
    }
  });

  it('[3.1.2] SIGNAL keeps its message; a constraint keeps its name', () => {
    const db = MysqlDatabase.create().sql(SQL).attach();
    const raised = db.mapError(mysqlError({ errno: 1644 }, 'stock is too low'), 'order');
    expect(raised).toBeInstanceOf(SqlRaisedError);
    expect(raised.message).toBe('stock is too low');
    const duplicate = db.mapError(
      mysqlError({ errno: 1062 }, "Duplicate entry 'a' for key 'users.uq_name'"),
    );
    expect(duplicate.params).toMatchObject({ constraint: 'uq_name' });
    const foreign = db.mapError(
      mysqlError(
        { errno: 1452 },
        'Cannot add or update a child row: a foreign key constraint fails (`x`.`o`, CONSTRAINT `fk_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`))',
      ),
    );
    expect(foreign.params).toMatchObject({ constraint: 'fk_user' });
  });

  it('[3.1.3] socket errors and lost connections are SqlUnavailableError', () => {
    const db = MysqlDatabase.create().sql(SQL).attach();
    expect(db.mapError(mysqlError({ code: 'ECONNREFUSED' }))).toBeInstanceOf(SqlUnavailableError);
    expect(db.mapError(mysqlError({ code: 'PROTOCOL_CONNECTION_LOST' }))).toBeInstanceOf(
      SqlUnavailableError,
    );
  });

  it('[3.1.4] a server that cannot be reached stops connect', async () => {
    const db = MysqlDatabase.create()
      .sql({ ...SQL, host: '127.0.0.1', port: 1, connectTimeoutMs: 1000 })
      .attach();
    await expect(db.connect()).rejects.toThrow(SqlUnavailableError);
    expect(db.isConnected).toBe(false);
  });
});
