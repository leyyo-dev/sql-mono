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
import { SqlMysql, SqlMysqlConfig } from '@leyyo/sql-mysql';

// Runs against a real server when SQL_MYSQL_HOST is set, with the other SQL_MYSQL_* keys of its
// config; skipped otherwise.
const isSet = process.env['SQL_MYSQL_HOST'] !== undefined;

const SQL: SqlServerOptions = { host: 'localhost', database: 'x', user: 'x', password: 'x' };

describe.skipIf(!isSet)('[2] MySQL server', () => {
  beforeAll(() => {
    config.load({ sources: [envSource()] });
  });

  sqlSuite(2, {
    // The suite names its connections; the values come from the loaded config.
    attach: (name) => SqlMysql.create(name).configure(config.get(SqlMysqlConfig)).attach(),
    dialect: {
      create: (t) => `CREATE TABLE ${t} (id INT PRIMARY KEY, name VARCHAR(100) NOT NULL UNIQUE)`,
      drop: (t) => `DROP TABLE ${t}`,
      insert: (t) => `INSERT INTO ${t} (id, name) VALUES (:id, :name)`,
      selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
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

  /** An error as mysql2 gives it. */
  const mysqlError = (fields: Record<string, unknown>, message = 'mysql failed'): Error =>
    Object.assign(new Error(message), fields);

  it('[3.1.1] maps the error numbers of the server', () => {
    const db = SqlMysql.create().configure(SQL).attach();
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
    const db = SqlMysql.create().configure(SQL).attach();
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
    const db = SqlMysql.create().configure(SQL).attach();
    expect(db.mapError(mysqlError({ code: 'ECONNREFUSED' }))).toBeInstanceOf(SqlUnavailableError);
    expect(db.mapError(mysqlError({ code: 'PROTOCOL_CONNECTION_LOST' }))).toBeInstanceOf(
      SqlUnavailableError,
    );
  });

  it('[3.1.4] a server that cannot be reached stops connect', async () => {
    const db = SqlMysql.create()
      .configure({ ...SQL, host: '127.0.0.1', port: 1, connectTimeoutMs: 1000 })
      .attach();
    await expect(db.connect()).rejects.toThrow(SqlUnavailableError);
    expect(db.isConnected).toBe(false);
  });
});
