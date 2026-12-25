import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { testMatch } from '@leyyo/core/testing';
import { SqlDeadlockError, sqls, type SqlBase, type SqlServerOptions } from '@leyyo/sql';
import { kyselies, SqlKysely, SqlKyselyHost, type SqlKyselyType } from '@leyyo/sql-kysely';
import { SqlMysql } from '@leyyo/sql-mysql';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { SqlSqlite } from '@leyyo/sql-sqlite';
import { vitestKit } from '@leyyo/test/vitest';

/** The table of the tests. */
interface Database {
  kysely_tx_note: { id: number; title: string };
}

const env = process.env;

afterEach(() => {
  kyselies.$testReset();
  sqls.$testReset();
});

/** The options of a server from its `SQL_<TYPE>_*` keys. */
function server(prefix: string): SqlServerOptions {
  return {
    host: env[`${prefix}_HOST`] ?? '',
    port: Number(env[`${prefix}_PORT`]),
    database: env[`${prefix}_DATABASE`] ?? '',
    user: env[`${prefix}_USER`] ?? '',
    password: env[`${prefix}_PASSWORD`] ?? '',
  };
}

/** The ids in the table, in order, read outside any transaction. */
async function idsOf(database: SqlBase): Promise<number[]> {
  const { rows } = await database.execute<{ id: number }>(
    'SELECT id FROM kysely_tx_note ORDER BY id',
  );
  return rows.map((r) => r.id);
}

/** The attached connection and a Kysely instance sharing it, with an empty table. */
async function shared(
  database: SqlBase,
  type: SqlKyselyType,
  options: object,
): Promise<SqlKysely<Database>> {
  await database.connect();
  const item = SqlKysely.create()
    .configure(type, options as never)
    .attach() as SqlKysely<Database>;
  await new SqlKyselyHost().resolve();
  assert.equal(item.isOwned, false);
  await database.execute(
    'CREATE TABLE IF NOT EXISTS kysely_tx_note (id INTEGER PRIMARY KEY, title VARCHAR(64) NOT NULL)',
  );
  await database.execute('DELETE FROM kysely_tx_note');
  return item;
}

/** A transaction of the connection covers the statements of Kysely: both ends. */
async function covers(database: SqlBase, item: SqlKysely<Database>): Promise<void> {
  await assert.rejects(
    database.transaction(async () => {
      await database.execute("INSERT INTO kysely_tx_note (id, title) VALUES (1, 'own')");
      await item.native.insertInto('kysely_tx_note').values({ id: 2, title: 'kysely' }).execute();
      // Kysely reads what the transaction wrote: it runs on its client.
      const seen = await item.native.selectFrom('kysely_tx_note').select('id').execute();
      assert.equal(seen.length, 2);
      throw new Error('roll back');
    }),
    { message: /roll back/ },
  );
  testMatch.same(await idsOf(database), []);
  await database.transaction(async () => {
    await database.execute("INSERT INTO kysely_tx_note (id, title) VALUES (1, 'own')");
    await item.native.insertInto('kysely_tx_note').values({ id: 2, title: 'kysely' }).execute();
  });
  testMatch.same(await idsOf(database), [1, 2]);
}

/** A Kysely transaction inside it is a savepoint; outside one it is Kysely's own. */
async function nests(database: SqlBase, item: SqlKysely<Database>): Promise<void> {
  await database.transaction(async () => {
    await item.native.insertInto('kysely_tx_note').values({ id: 1, title: 'kept' }).execute();
    await assert.rejects(
      item.native.transaction().execute(async (trx) => {
        await trx.insertInto('kysely_tx_note').values({ id: 2, title: 'undone' }).execute();
        throw new Error('inner');
      }),
      { message: /inner/ },
    );
    await item.native.transaction().execute(async (trx) => {
      await trx.insertInto('kysely_tx_note').values({ id: 3, title: 'kept' }).execute();
    });
  });
  testMatch.same(await idsOf(database), [1, 3]);
  // Outside a transaction of the connection: Kysely's own, which commits and rolls back itself.
  await item.native.transaction().execute(async (trx) => {
    await trx.insertInto('kysely_tx_note').values({ id: 4, title: 'own' }).execute();
  });
  await assert.rejects(
    item.native.transaction().execute(async (trx) => {
      await trx.insertInto('kysely_tx_note').values({ id: 5, title: 'undone' }).execute();
      throw new Error('own');
    }),
    { message: /own/ },
  );
  testMatch.same(await idsOf(database), [1, 3, 4]);
  // The client went back to the pool each time: a statement of the connection still runs.
  await database.execute('DELETE FROM kysely_tx_note');
}

describe('SQLite in a transaction of the leyyo connection', () => {
  test('[sql-t424] a transaction of the connection covers the statements of Kysely: committed with it, rolled back with it', async () => {
    const options = { file: ':memory:' };
    const database = SqlSqlite.create().configure(options).attach();
    const item = await shared(database, 'sqlite', options);
    await covers(database, item);
    await database.close();
  });

  test('[sql-t425] a Kysely transaction inside it is a savepoint, and outside one it is its own', async () => {
    const options = { file: ':memory:' };
    const database = SqlSqlite.create().configure(options).attach();
    const item = await shared(database, 'sqlite', options);
    await nests(database, item);
    await database.close();
  });

  test('[sql-t470] a Kysely transaction takes the write lock of the file when it starts, so a write after a read cannot fail for another writer; a read-only one takes none', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-kysely-lock-'));
    const options = { file: join(dir, 'app.db'), busyTimeoutMs: 0 };
    const database = SqlSqlite.create().configure(options).attach();
    const item = await shared(database, 'sqlite', options);
    // Another process, as far as SQLite is concerned; it never waits.
    const outside = new DatabaseSync(options.file);
    // Readers do not hold up a writer there, so only a write lock refuses its write.
    outside.exec('PRAGMA journal_mode = WAL');
    const write = (id: number): void => {
      outside.prepare("INSERT INTO kysely_tx_note (id, title) VALUES (?, 'outside')").run(id);
    };
    try {
      await item.native.transaction().execute(async (trx) => {
        await trx.selectFrom('kysely_tx_note').select('id').execute();
        assert.throws(() => {
          write(1);
        }, /database is locked/);
        await trx.insertInto('kysely_tx_note').values({ id: 2, title: 'kysely' }).execute();
      });
      await item.native
        .transaction()
        .setAccessMode('read only')
        .execute((trx) => {
          write(3);
          return trx.selectFrom('kysely_tx_note').select('id').execute();
        });
      // A start that finds the lock taken rejects, runs nothing and gives the connection back.
      outside.exec('BEGIN IMMEDIATE');
      await assert.rejects(
        item.native
          .transaction()
          .execute((trx) =>
            trx.insertInto('kysely_tx_note').values({ id: 4, title: 'kysely' }).execute(),
          ),
        /database is locked/,
      );
      outside.exec('COMMIT');
      testMatch.same(await idsOf(database), [2, 3]);
    } finally {
      outside.close();
      await database.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(env['SQL_POSTGRES_HOST'] === undefined)(
  'PostgreSQL in a transaction of the leyyo connection',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/sql-kysely',
      target: 'PostgreSQL 16 (postgres:16-alpine)',
      kind: 'container',
    });
    test('[sql-t426] a transaction of the connection covers the statements of Kysely: committed with it, rolled back with it', async () => {
      const options = server('SQL_POSTGRES');
      const database = SqlPostgres.create().configure(options).attach();
      const item = await shared(database, 'postgres', options);
      await covers(database, item);
      await database.close();
    });

    test('[sql-t427] a Kysely transaction inside it is a savepoint, and outside one it is its own', async () => {
      const options = server('SQL_POSTGRES');
      const database = SqlPostgres.create().configure(options).attach();
      const item = await shared(database, 'postgres', options);
      await nests(database, item);
      await database.close();
    });
  },
);

describe.skipIf(env['SQL_MYSQL_HOST'] === undefined)(
  'MySQL in a transaction of the leyyo connection',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/sql-kysely',
      target: 'MySQL 8.4 (mysql:8.4)',
      kind: 'container',
    });
    test('[sql-t428] a transaction of the connection covers the statements of Kysely, and a Kysely transaction inside it is a savepoint', async () => {
      const options = server('SQL_MYSQL');
      const database = SqlMysql.create().configure(options).attach();
      const item = await shared(database, 'mysql', options);
      await covers(database, item);
      await database.execute('DELETE FROM kysely_tx_note');
      await nests(database, item);
      await database.close();
    });

    test('[sql-t505] a deadlock Kysely hears ends the transaction it joined: nothing after it is kept', async () => {
      const options = server('SQL_MYSQL');
      const database = SqlMysql.create().configure(options).attach();
      const item = await shared(database, 'mysql', options);
      await database.execute("INSERT INTO kysely_tx_note (id, title) VALUES (1, 'a'), (2, 'b')");
      const touch = (id: number): Promise<unknown> =>
        database.execute(`UPDATE kysely_tx_note SET title = 'other' WHERE id = ${String(id)}`);
      const held = Promise.withResolvers<undefined>();
      const other = Promise.withResolvers<undefined>();
      // The larger transaction: MySQL rolls the smaller one back.
      const winner = database.transaction(async () => {
        await database.execute(
          "INSERT INTO kysely_tx_note (id, title) VALUES (11, 'w'), (12, 'w'), (13, 'w'), (14, 'w')",
        );
        await touch(2);
        held.resolve(undefined);
        await other.promise;
        await touch(1);
      });
      await held.promise;
      const loser = database.transaction(async () => {
        await touch(1);
        other.resolve(undefined);
        await assert.rejects(
          item.native
            .updateTable('kysely_tx_note')
            .set({ title: 'x' })
            .where('id', '=', 2)
            .execute(),
          { errno: 1213 },
        );
        await assert.rejects(
          item.native.insertInto('kysely_tx_note').values({ id: 21, title: 'x' }).execute(),
          { errno: 1213 },
        );
        await assert.rejects(
          database.execute("INSERT INTO kysely_tx_note (id, title) VALUES (22, 'x')"),
          SqlDeadlockError,
        );
      });
      await assert.rejects(loser, SqlDeadlockError);
      await winner;
      testMatch.same(await idsOf(database), [1, 2, 11, 12, 13, 14]);
      await database.close();
    });

    test('[sql-t508] a deadlock a stream hears ends the joined transaction too, and no stream runs after it', async () => {
      const options = server('SQL_MYSQL');
      const database = SqlMysql.create().configure(options).attach();
      const item = await shared(database, 'mysql', options);
      await database.execute("INSERT INTO kysely_tx_note (id, title) VALUES (1, 'a'), (2, 'b')");
      const touch = (id: number): Promise<unknown> =>
        database.execute(`UPDATE kysely_tx_note SET title = 'other' WHERE id = ${String(id)}`);
      const read = async (): Promise<void> => {
        for await (const row of item.native
          .selectFrom('kysely_tx_note')
          .selectAll()
          .where('id', '=', 2)
          .forUpdate()
          .stream()) {
          assert.ok(row);
        }
      };
      const held = Promise.withResolvers<undefined>();
      const other = Promise.withResolvers<undefined>();
      const winner = database.transaction(async () => {
        await database.execute(
          "INSERT INTO kysely_tx_note (id, title) VALUES (11, 'w'), (12, 'w'), (13, 'w'), (14, 'w')",
        );
        await touch(2);
        held.resolve(undefined);
        await other.promise;
        await touch(1);
      });
      await held.promise;
      const loser = database.transaction(async () => {
        await touch(1);
        other.resolve(undefined);
        await assert.rejects(read(), { errno: 1213 });
        await assert.rejects(read(), { errno: 1213 });
        await assert.rejects(
          database.execute("INSERT INTO kysely_tx_note (id, title) VALUES (22, 'x')"),
          SqlDeadlockError,
        );
      });
      await assert.rejects(loser, SqlDeadlockError);
      await winner;
      testMatch.same(await idsOf(database), [1, 2, 11, 12, 13, 14]);
      await database.close();
    });
    test('[sql-t510] queries of Kysely side by side in a transaction never give its connection back to the pool', async () => {
      const options = { ...server('SQL_MYSQL'), pool: { max: 2 } };
      const database = SqlMysql.create().configure(options).attach();
      const item = await shared(database, 'mysql', options);
      const all = (): Promise<unknown> =>
        item.native.selectFrom('kysely_tx_note').selectAll().execute();
      const idOf = async (): Promise<number | undefined> => {
        const { rows } = await database.execute<{ id: number }>('SELECT CONNECTION_ID() AS id');
        return rows[0]?.id;
      };
      await database.transaction(async () => {
        const own = await idOf();
        await Promise.all([all(), all(), all()]);
        const others = await database.outsideTransaction(() => Promise.all([idOf(), idOf()]));
        assert.ok(!others.includes(own), `${String(own)} of ${others.join()}`);
      });
      await database.close();
    });
  },
);
