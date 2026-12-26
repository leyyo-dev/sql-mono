import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { ConflictError, DeveloperError, UnprocessableContentError } from '@leyyo/core';
import {
  SqlDuplicateError,
  SqlIntegrityError,
  SqlQueryError,
  SqlUnavailableError,
  type SqlBase,
  type SqlParams,
  type SqlUniques,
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
  /**
   * Where the fields of a taken unique value come from: the error of the database names the
   * columns (`reported`: PostgreSQL, SQLite, Oracle 23ai), or only the constraint, so they are
   * declared with `.uniques(...)` (`declared`: MySQL, SQL Server). Without it the test of the
   * fields is skipped.
   */
  readonly fields?: 'reported' | 'declared';
  /**
   * Whether the error of a taken unique value names its table; `true` by default. CockroachDB names
   * only the constraint, so its table stays unknown.
   */
  readonly namesTable?: boolean;
  /**
   * Whether a transaction of the driver holds a client of its library (`activeNative`); `true` by
   * default. Without one `activeNative()` inside a transaction is a developer error
   * (`leyyo.sql.no-transaction-native`).
   */
  readonly hasTransactionNative?: boolean;
  /**
   * Whether the database has savepoints (`savepoint`, `@Transactional({ propagation: 'nested' })`);
   * `true` by default. Without them the driver refuses a savepoint
   * (`leyyo.sql.unsupported-transaction`).
   */
  readonly hasSavepoints?: boolean;
}

/** What the suite runs on. */
export interface SqlSuiteTarget {
  /**
   * Creates an attached, unopened connection; the name is unique per call. `uniques` goes to
   * `.uniques(...)` of the setup when given.
   */
  readonly attach: (name: string, uniques?: SqlUniques) => SqlBase;
  /**
   * Creates an attached, unopened connection whose pool has at most `poolMax` connections. Given,
   * the suite checks that open transactions leave one of them free for the work beside them;
   * without it (a database without a pool) the test is skipped.
   */
  readonly attachPool?: (name: string, poolMax: number) => SqlBase;
  /** The statements of the database. */
  readonly dialect: SqlSuiteDialect;
  /**
   * Inserts a row of the suite's table through the client of an open transaction
   * (`db.activeNative()`), with the library's own call. Given, the suite checks that such a
   * statement is committed and rolled back with the transaction; without it only the lookup is
   * checked.
   */
  readonly insertNative?: (
    native: unknown,
    table: string,
    id: number,
    name: string,
  ) => Promise<unknown>;
}

/**
 * The behaviour every SQL driver must have: `sqlSuite(2, { attach, dialect })`. The suite opens
 * the connection, works on a table of its own, drops it and closes the connection at the end.
 */
export function sqlSuite(_file: number, target: SqlSuiteTarget): void {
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

  describe(`execute`, () => {
    test(`[sql-t25] inserts rows and tells how many`, async () => {
      assert.equal((await db.execute(dialect.insert(table), dialect.params(1, 'one'))).affected, 1);
      assert.equal((await db.execute(dialect.insert(table), dialect.params(2, 'two'))).affected, 1);
    });

    test(`[sql-t26] selects rows`, async () => {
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

    test(`[sql-t27] updates a row`, async () => {
      const result = await db.execute(dialect.rename(table), dialect.params(2, 'second'));
      assert.equal(result.affected, 1);
      testMatch.same(result.rows, []);
    });
  });

  const { attachPool } = target;
  describe.skipIf(attachPool === undefined)(`a full pool`, () => {
    test(`[sql-t513] more transactions than connections, each with work beside it, all end`, async () => {
      assert.ok(attachPool !== undefined);
      const small = attachPool(`small-${suffix}`, 3);
      const rows = `${table}_pool`;
      await db.execute(dialect.create(rows));
      try {
        await small.connect();
        const one = (id: number): Promise<void> =>
          small.transaction(async (tx) => {
            await tx.execute(dialect.insert(rows), dialect.params(id, `in ${String(id)}`));
            // Long enough for every transaction that may to be open.
            await testTool.settle(100);
            const beside = id + 100;
            await small.outsideTransaction(() =>
              small.transaction((own) =>
                own.execute(dialect.insert(rows), dialect.params(beside, `by ${String(id)}`)),
              ),
            );
          });
        await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(one));
        assert.equal((await small.execute(dialect.selectAll(rows))).rows.length, 16);
      } finally {
        await small.close();
        await db.execute(dialect.drop(rows));
      }
    }, 60_000);
  });

  describe(`errors`, () => {
    test(`[sql-t28] a duplicate key is SqlDuplicateError (409)`, async () => {
      await assert.rejects(
        db.execute(dialect.insert(table), dialect.params(1, 'again')),
        SqlDuplicateError,
      );
    });

    test(`[sql-t283] a taken unique value names its table and fields, never the value; declared fields win`, async (ctx) => {
      if (dialect.fields === undefined) {
        ctx.skip();
      }
      await db.execute(dialect.insert(table), dialect.params(283, 'taken'));
      const taken = (on: SqlBase): Promise<unknown> =>
        on.execute(dialect.insert(table), dialect.params(284, 'taken')).then(
          () => undefined,
          (e: unknown) => e,
        );
      const error = await taken(db);
      assert.ok(error instanceof SqlDuplicateError);
      assert.equal(error.table?.toLowerCase(), dialect.namesTable === false ? undefined : table);
      testMatch.same(error.fields, dialect.fields === 'reported' ? ['name'] : []);
      assert.ok(!JSON.stringify(error.params).includes('taken'));
      const constraint = error.params['constraint'];
      if (typeof constraint !== 'string') {
        // SQLite names no constraint for a column; there is nothing to declare.
        return;
      }
      const declared = target.attach(`suite-${suffix}-uniques`, { [constraint]: ['label'] });
      await declared.connect();
      try {
        const again = await taken(declared);
        assert.ok(again instanceof SqlDuplicateError);
        testMatch.same(again.fields, ['label']);
      } finally {
        await declared.close();
      }
    });

    test(`[sql-t29] a wrong statement is SqlQueryError`, async () => {
      await assert.rejects(db.execute(`SELEC id FROM ${table}`), SqlQueryError);
      await assert.rejects(db.execute(`SELECT nope FROM ${table}`), SqlQueryError);
    });

    test(`[sql-t30] the error names the connection and the operation`, async () => {
      const error = await db.execute(`SELEC 1`).then(
        () => undefined,
        (e: unknown) => e,
      );
      assert.ok(error instanceof SqlQueryError);
      testMatch.like(error.params, { connection: db.name, driver: db.tech, op: 'execute' });
    });

    test(`[sql-t31] a NULL into a NOT NULL column is SqlIntegrityError (422), not a duplicate`, async () => {
      // `name` is NOT NULL; the dialect's params pass the value through as it is.
      const error = await db
        .execute(dialect.insert(table), dialect.params(90, null as unknown as string))
        .catch((e: unknown) => e);
      assert.ok(error instanceof SqlIntegrityError);
      assert.ok(error instanceof UnprocessableContentError);
      assert.ok(!(error instanceof ConflictError));
    });
  });

  describe(`connection`, () => {
    test(`[sql-t32] gives the native client while open`, () => {
      assert.equal(db.isConnected, true);
      assert.notEqual(db.native, undefined);
    });

    test(`[sql-t33] a closed connection runs nothing and has no native client`, async () => {
      const other = target.attach(`suite-${suffix}-closed`);
      await other.connect();
      await other.close();
      assert.equal(other.isConnected, false);
      await assert.rejects(other.execute(dialect.selectAll(table)), SqlUnavailableError);
      assert.throws(() => other.native, DeveloperError);
    });
  });

  describe(`transactions, batches and streams`, () => {
    const ids = async (): Promise<number[]> =>
      (await db.execute<{ id: number | bigint }>(dialect.selectAll(table))).rows.map((r) =>
        Number(r.id),
      );

    test(`[sql-t34] a transaction commits its statements together`, async () => {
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

    test(`[sql-t35] a work that throws rolls back its statements`, async () => {
      const failure = await db
        .transaction(async (tx) => {
          await tx.execute(dialect.insert(table), dialect.params(12, 'twelve'));
          await tx.execute(dialect.insert(table), dialect.params(10, 'ten again'));
        })
        .catch((e: unknown) => e);
      assert.ok(failure instanceof SqlDuplicateError);
      assert.ok(!(await ids()).includes(12));
    });

    test(`[sql-t392] a savepoint that throws undoes only its own statements; the transaction goes on`, async () => {
      if (dialect.hasSavepoints === false) {
        const refused = await testTool.rejectionOf(
          db.transaction(() => db.savepoint(() => Promise.resolve())),
        );
        testMatch.like(refused, { code: 'leyyo.sql.unsupported-transaction' });
        return;
      }
      const later: string[] = [];
      await db.transaction(async (tx) => {
        await tx.execute(dialect.insert(table), dialect.params(60, 'sixty'));
        const failure = await db
          .savepoint(async (inner) => {
            inner.afterCommit(() => later.push('undone'));
            await inner.execute(dialect.insert(table), dialect.params(61, 'sixty-one'));
            // a taken key: PostgreSQL aborts the transaction until the rollback to the savepoint
            await inner.execute(dialect.insert(table), dialect.params(60, 'sixty again'));
          })
          .catch((e: unknown) => e);
        assert.ok(failure instanceof SqlDuplicateError);
        await db.savepoint(async (inner) => {
          inner.afterCommit(() => later.push('kept'));
          await inner.execute(dialect.insert(table), dialect.params(62, 'sixty-two'));
        });
      });
      const found = await ids();
      assert.ok(found.includes(60) && found.includes(62) && !found.includes(61), String(found));
      testMatch.same(later, ['kept']);
      testMatch.like(await testTool.rejectionOf(db.savepoint(() => Promise.resolve())), {
        code: 'leyyo.sql.savepoint-outside',
      });
    });

    test(`[sql-t421] activeNative gives the client the open transaction holds; its statements commit and roll back with it`, async () => {
      assert.equal(db.activeNative(), undefined);
      if (dialect.hasTransactionNative === false) {
        const refused = await testTool.rejectionOf(
          db.transaction(() => Promise.resolve(db.activeNative())),
        );
        testMatch.like(refused, { code: 'leyyo.sql.no-transaction-native' });
        return;
      }
      const { insertNative } = target;
      const kept = await db.transaction(async (tx) => {
        const client = db.activeNative();
        assert.ok(typeof client === 'object' && client !== null);
        assert.equal(db.activeNative(tx), client);
        if (dialect.hasSavepoints !== false) {
          await db.savepoint((inner) => {
            assert.equal(db.activeNative(inner), client);
            assert.equal(db.activeNative(), client);
            return Promise.resolve();
          });
        }
        if (insertNative !== undefined) {
          await insertNative(client, table, 70, 'seventy');
          // the transaction reads what its client wrote before the commit
          const seen = await tx.execute<{ id: number | bigint }>(dialect.selectAll(table));
          assert.ok(seen.rows.some((r) => Number(r.id) === 70));
        }
        return tx;
      });
      assert.equal(db.activeNative(kept), undefined);
      assert.equal(db.activeNative(), undefined);
      if (insertNative === undefined) {
        return;
      }
      assert.ok((await ids()).includes(70));
      await assert.rejects(
        db.transaction(async () => {
          await insertNative(db.activeNative(), table, 71, 'seventy-one');
          throw new TypeError('the work fails');
        }),
        TypeError,
      );
      assert.ok(!(await ids()).includes(71));
    });

    test(`[sql-t36] a batch inserts every set, or none when one fails`, async () => {
      const sets = [20, 21, 22, 23, 24].map((id) => dialect.params(id, `n${String(id)}`));
      assert.equal((await db.batch(dialect.insert(table), sets)).affected, 5);
      const broken = [30, 31, 30].map((id) => dialect.params(id, `b${String(id)}`));
      await assert.rejects(db.batch(dialect.insert(table), broken), SqlDuplicateError);
      testMatch.same(await ids(), testMatch.someOf([20, 21, 22, 23, 24]));
      assert.ok(!(await ids()).includes(30));
    });

    test(`[sql-t37] a stream gives the rows as they come; breaking off frees the connection`, async () => {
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

    test(`[sql-t38] a read-only transaction refuses writes, or the driver refuses the option`, async () => {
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
