import { afterEach, describe, expect, it } from 'vitest';
import { SqlRaisedError, sqls } from '@leyyo/sql';
import { sqlSuite } from '@leyyo/sql/testing';
import { SqliteDatabase } from '@leyyo/sql-sqlite';

// SQLite runs in memory, so the shared suite always runs.
sqlSuite(2, {
  attach: (name) => SqliteDatabase.create(name).sql({ file: ':memory:' }).attach(),
  dialect: {
    create: (t) => `CREATE TABLE ${t} (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)`,
    drop: (t) => `DROP TABLE ${t}`,
    insert: (t) => `INSERT INTO ${t} (id, name) VALUES (?, ?)`,
    selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
    rename: (t) => `UPDATE ${t} SET name = ?2 WHERE id = ?1`,
    params: (id, name) => [id, name],
  },
});

describe('[3.1] SQLite', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  it('[3.1.1] takes named parameters', async () => {
    const db = SqliteDatabase.create('named').sql({ file: ':memory:' }).attach();
    await db.connect();
    const result = await db.execute<{ total: number }>('SELECT :a + :b AS total', { a: 1, b: 2 });
    expect(result.rows).toEqual([{ total: 3 }]);
    await db.close();
  });

  it('[3.1.2] RAISE in a trigger is SqlRaisedError with its message', async () => {
    const db = SqliteDatabase.create('raised').sql({ file: ':memory:' }).attach();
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
});
