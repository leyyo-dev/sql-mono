import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { ConflictError, DeveloperError, UnprocessableContentError } from '@leyyo/core';
import {
  SqlDuplicateError,
  SqlIntegrityError,
  SqlQueryError,
  SqlUnavailableError,
  type SqlBase,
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
  /**
   * What a read-only transaction does with a write: the database refuses it, or the driver refuses
   * the option (`leyyo.sql.unsupported-transaction`).
   */
  readonly readOnly: 'refuses-writes' | 'unsupported';
}

/** What the suite runs on. */
export interface SqlSuiteTarget {
  /** Creates an attached, unopened connection; the name is unique per call. */
  readonly attach: (name: string) => SqlBase;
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
  let db: SqlBase;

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
    test(`[${n}.1.1] inserts rows and tells how many`, async () => {
      assert.equal((await db.execute(dialect.insert(table), dialect.params(1, 'one'))).affected, 1);
      assert.equal((await db.execute(dialect.insert(table), dialect.params(2, 'two'))).affected, 1);
    });

    test(`[${n}.1.2] selects rows`, async () => {
      const result = await db.execute<{ id: number | bigint; name: string }>(
        dialect.selectAll(table),
      );
      testMatch.same(
        result.rows.map((r) => [Number(r.id), r.name]),
        [
          [1, 'one'],
          [2, 'two'],
        ],
      );
      assert.equal(result.affected, 0);
    });

    test(`[${n}.1.3] updates a row`, async () => {
      const result = await db.execute(dialect.rename(table), dialect.params(2, 'second'));
      assert.equal(result.affected, 1);
      testMatch.same(result.rows, []);
    });
  });

  describe(`[${n}.2] errors`, () => {
    test(`[${n}.2.1] a duplicate key is SqlDuplicateError (409)`, async () => {
      await assert.rejects(
        db.execute(dialect.insert(table), dialect.params(1, 'again')),
        SqlDuplicateError,
      );
    });

    test(`[${n}.2.2] a wrong statement is SqlQueryError`, async () => {
      await assert.rejects(db.execute(`SELEC id FROM ${table}`), SqlQueryError);
      await assert.rejects(db.execute(`SELECT nope FROM ${table}`), SqlQueryError);
    });

    test(`[${n}.2.3] the error names the connection and the operation`, async () => {
      const error = await db.execute(`SELEC 1`).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(error instanceof SqlQueryError);
      testMatch.like(error.params, { database: db.name, op: 'execute' });
    });

    test(`[${n}.2.4] a NULL into a NOT NULL column is SqlIntegrityError (422), not a duplicate`, async () => {
      // `name` is NOT NULL; the dialect's params pass the value through as it is.
      const error = await db
        .execute(dialect.insert(table), dialect.params(90, null as unknown as string))
        .catch((e: unknown) => e);
      assert.ok(error instanceof SqlIntegrityError);
      assert.ok(error instanceof UnprocessableContentError);
      assert.ok(!(error instanceof ConflictError));
    });
  });

  describe(`[${n}.3] connection`, () => {
    test(`[${n}.3.1] gives the native client while open`, () => {
      assert.equal(db.isConnected, true);
      assert.notEqual(db.native, undefined);
    });

    test(`[${n}.3.2] a closed connection runs nothing and has no native client`, async () => {
      const other = target.attach(`suite-${suffix}-closed`);
      await other.connect();
      await other.close();
      assert.equal(other.isConnected, false);
      await assert.rejects(other.execute(dialect.selectAll(table)), SqlUnavailableError);
      assert.throws(() => other.native, DeveloperError);
    });
  });

  describe(`[${n}.4] transactions, batches and streams`, () => {
    const ids = async (): Promise<number[]> =>
      (await db.execute<{ id: number | bigint }>(dialect.selectAll(table))).rows.map((r) =>
        Number(r.id),
      );

    test(`[${n}.4.1] a transaction commits its statements together`, async () => {
      const result = await db.transaction(
        async (tx) => {
          await tx.execute(dialect.insert(table), dialect.params(10, 'ten'));
          await tx.execute(dialect.insert(table), dialect.params(11, 'eleven'));
          return (await tx.execute<{ id: number }>(dialect.selectAll(table))).rows.length;
        },
        { isolation: 'repeatable-read' },
      );
      assert.ok(result >= 2);
      testMatch.same(await ids(), testMatch.someOf([10, 11]));
    });

    test(`[${n}.4.2] a work that throws rolls back its statements`, async () => {
      const failure = await db
        .transaction(async (tx) => {
          await tx.execute(dialect.insert(table), dialect.params(12, 'twelve'));
          await tx.execute(dialect.insert(table), dialect.params(10, 'ten again'));
        })
        .catch((e: unknown) => e);
      assert.ok(failure instanceof SqlDuplicateError);
      assert.ok(!(await ids()).includes(12));
    });

    test(`[${n}.4.3] a batch inserts every set, or none when one fails`, async () => {
      const sets = [20, 21, 22, 23, 24].map((id) => dialect.params(id, `n${String(id)}`));
      assert.equal((await db.batch(dialect.insert(table), sets)).affected, 5);
      const broken = [30, 31, 30].map((id) => dialect.params(id, `b${String(id)}`));
      await assert.rejects(db.batch(dialect.insert(table), broken), SqlDuplicateError);
      testMatch.same(await ids(), testMatch.someOf([20, 21, 22, 23, 24]));
      assert.ok(!(await ids()).includes(30));
    });

    test(`[${n}.4.4] a stream gives the rows as they come; breaking off frees the connection`, async () => {
      const streamed: number[] = [];
      for await (const row of db.stream<{ id: number | bigint }>(dialect.selectAll(table))) {
        streamed.push(Number(row.id));
      }
      testMatch.same(streamed, await ids());
      for (let round = 0; round < 3; round++) {
        for await (const row of db.stream<{ id: number | bigint }>(dialect.selectAll(table))) {
          assert.ok(Number(row.id) > 0);
          break;
        }
      }
      const inside = await db.transaction(async (tx) => {
        const got: number[] = [];
        for await (const row of tx.stream<{ id: number | bigint }>(dialect.selectAll(table))) {
          got.push(Number(row.id));
        }
        return got;
      });
      testMatch.same(inside, streamed);
      assert.equal((await db.execute(dialect.selectAll(table))).rows.length, streamed.length);
    });

    test(`[${n}.4.5] a read-only transaction refuses writes, or the driver refuses the option`, async () => {
      const failure = await db
        .transaction((tx) => tx.execute(dialect.insert(table), dialect.params(40, 'forty')), {
          isReadOnly: true,
        })
        .catch((e: unknown) => e);
      if (dialect.readOnly === 'unsupported') {
        assert.equal((failure as DeveloperError).code, 'leyyo.sql.unsupported-transaction');
      } else {
        assert.ok(failure instanceof Error);
      }
      assert.ok(!(await ids()).includes(40));
    });
  });
}
