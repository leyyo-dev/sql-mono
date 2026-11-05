import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DeveloperError } from '@leyyo/core';
import {
  SqlConstraintError,
  SqlQueryError,
  SqlUnavailableError,
  type SqlDatabase,
  type SqlParams,
} from '@leyyo/sql';

/**
 * The statements of the suite in the database's own dialect, on a table whose name the suite
 * gives: `id` an integer primary key, `name` a unique, non-null text.
 */
export interface SqlSuiteDialect {
  /** Creates the table. */
  readonly create: (table: string) => string;
  /** Drops the table. */
  readonly drop: (table: string) => string;
  /** Inserts a row: its parameters are `params(id, name)`. */
  readonly insert: (table: string) => string;
  /** Selects `id` and `name` of every row, ordered by `id`. */
  readonly selectAll: (table: string) => string;
  /** Renames the row of an id: its parameters are `params(id, name)`. */
  readonly rename: (table: string) => string;
  /** The parameters of `insert` and `rename`, in the database's own form. */
  readonly params: (id: number, name: string) => SqlParams;
}

/** What the suite runs on. */
export interface SqlSuiteTarget {
  /** Creates an attached, unopened connection; the name is unique per call. */
  readonly attach: (name: string) => SqlDatabase;
  /** The statements of the database. */
  readonly dialect: SqlSuiteDialect;
}

/**
 * The behaviour every SQL driver must have: `sqlSuite(2, { attach, dialect })`. The suite opens
 * the connection, works on a table of its own, drops it and closes the connection at the end.
 */
export function sqlSuite(file: number, target: SqlSuiteTarget): void {
  const n = String(file);
  const suffix = `${String(process.pid)}-${String(Date.now())}`;
  const table = `leyyo_suite_${suffix.replace('-', '_')}`;
  const { dialect } = target;
  let db: SqlDatabase;

  beforeAll(async () => {
    db = target.attach(`suite-${suffix}`);
    await db.connect();
    await db.execute(dialect.create(table));
  });

  afterAll(async () => {
    if (db.isConnected) {
      await db.execute(dialect.drop(table));
      await db.close();
    }
  });

  describe(`[${n}.1] execute`, () => {
    it(`[${n}.1.1] inserts rows and tells how many`, async () => {
      expect((await db.execute(dialect.insert(table), dialect.params(1, 'one'))).affected).toBe(1);
      expect((await db.execute(dialect.insert(table), dialect.params(2, 'two'))).affected).toBe(1);
    });

    it(`[${n}.1.2] selects rows`, async () => {
      const result = await db.execute<{ id: number | bigint; name: string }>(
        dialect.selectAll(table),
      );
      expect(result.rows.map((r) => [Number(r.id), r.name])).toEqual([
        [1, 'one'],
        [2, 'two'],
      ]);
      expect(result.affected).toBe(0);
    });

    it(`[${n}.1.3] updates a row`, async () => {
      const result = await db.execute(dialect.rename(table), dialect.params(2, 'second'));
      expect(result.affected).toBe(1);
      expect(result.rows).toEqual([]);
    });
  });

  describe(`[${n}.2] errors`, () => {
    it(`[${n}.2.1] a duplicate key is SqlConstraintError`, async () => {
      await expect(db.execute(dialect.insert(table), dialect.params(1, 'again'))).rejects.toThrow(
        SqlConstraintError,
      );
    });

    it(`[${n}.2.2] a wrong statement is SqlQueryError`, async () => {
      await expect(db.execute(`SELEC id FROM ${table}`)).rejects.toThrow(SqlQueryError);
      await expect(db.execute(`SELECT nope FROM ${table}`)).rejects.toThrow(SqlQueryError);
    });

    it(`[${n}.2.3] the error names the connection and the operation`, async () => {
      const error = await db.execute(`SELEC 1`).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(SqlQueryError);
      expect((error as SqlQueryError).params).toMatchObject({ database: db.name, op: 'execute' });
    });
  });

  describe(`[${n}.3] connection`, () => {
    it(`[${n}.3.1] gives the native client while open`, () => {
      expect(db.isConnected).toBe(true);
      expect(db.native).toBeDefined();
    });

    it(`[${n}.3.2] a closed connection runs nothing and has no native client`, async () => {
      const other = target.attach(`suite-${suffix}-closed`);
      await other.connect();
      await other.close();
      expect(other.isConnected).toBe(false);
      await expect(other.execute(dialect.selectAll(table))).rejects.toThrow(SqlUnavailableError);
      expect(() => other.native).toThrow(DeveloperError);
    });
  });
}
