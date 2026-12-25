import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { testMatch } from '@leyyo/core/testing';
import { SqlDeadlockError, sqls, type SqlBase, type SqlServerOptions } from '@leyyo/sql';
import { knexes, SqlKnex, SqlKnexHost, type SqlKnexType } from '@leyyo/sql-knex';
import { SqlMssql } from '@leyyo/sql-mssql';
import { SqlMysql } from '@leyyo/sql-mysql';
import { SqlOracle } from '@leyyo/sql-oracle';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { SqlSqlite } from '@leyyo/sql-sqlite';
import { vitestKit } from '@leyyo/test/vitest';

const env = process.env;

afterEach(() => {
  knexes.$testReset();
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

/** The ids in the table, in order, read outside any transaction through the connection. */
async function idsOf(item: SqlKnex): Promise<number[]> {
  const { rows } = await item.execute<{ id: number | string }>(
    item.native('knex_tx_note').select('id').orderBy('id'),
  );
  return rows.map((r) => Number(r.id));
}

/** Writes a row through the connection itself (`database.execute`), in the type's own SQL. */
async function own(item: SqlKnex, id: number): Promise<void> {
  await item.execute(item.native('knex_tx_note').insert({ id, title: 'own' }));
}

/** Empties the table through the connection. */
async function clear(item: SqlKnex): Promise<void> {
  await item.execute(item.native('knex_tx_note').delete());
}

/** The attached connection and a knex instance sharing it, with an empty table. */
async function shared(database: SqlBase, type: SqlKnexType, options: object): Promise<SqlKnex> {
  await database.connect();
  const item = SqlKnex.create()
    .configure(type, options as never)
    .attach();
  await new SqlKnexHost().resolve();
  assert.equal(item.isOwned, false);
  await item.native.schema.dropTableIfExists('knex_tx_note');
  await item.native.schema.createTable('knex_tx_note', (t) => {
    t.integer('id').primary();
    t.string('title', 64).notNullable();
  });
  return item;
}

/** A transaction of the connection covers the statements of knex: both ends. */
async function covers(database: SqlBase, item: SqlKnex): Promise<void> {
  await assert.rejects(
    database.transaction(async () => {
      await own(item, 1);
      await item.native('knex_tx_note').insert({ id: 2, title: 'knex' });
      // knex reads what the transaction wrote: it runs on its client.
      const seen = await item.native('knex_tx_note').select<{ id: number }[]>('id');
      assert.equal(seen.length, 2);
      throw new Error('roll back');
    }),
    { message: /roll back/ },
  );
  testMatch.same(await idsOf(item), []);
  await database.transaction(async () => {
    await own(item, 1);
    await item.native('knex_tx_note').insert({ id: 2, title: 'knex' });
  });
  testMatch.same(await idsOf(item), [1, 2]);
}

/** A knex transaction inside it is a savepoint; outside one it is knex's own. */
async function nests(database: SqlBase, item: SqlKnex): Promise<void> {
  await database.transaction(async () => {
    await item.native('knex_tx_note').insert({ id: 1, title: 'kept' });
    await assert.rejects(
      item.native.transaction(async (trx) => {
        await trx('knex_tx_note').insert({ id: 2, title: 'undone' });
        throw new Error('inner');
      }),
      { message: /inner/ },
    );
    await item.native.transaction(async (trx) => {
      await trx('knex_tx_note').insert({ id: 3, title: 'kept' });
    });
  });
  testMatch.same(await idsOf(item), [1, 3]);
  // Outside a transaction of the connection: knex's own, which commits and rolls back itself.
  await item.native.transaction(async (trx) => {
    await trx('knex_tx_note').insert({ id: 4, title: 'own' });
  });
  await assert.rejects(
    item.native.transaction(async (trx) => {
      await trx('knex_tx_note').insert({ id: 5, title: 'undone' });
      throw new Error('own');
    }),
    { message: /own/ },
  );
  testMatch.same(await idsOf(item), [1, 3, 4]);
  // The client went back to the pool each time: a statement of the connection still runs.
  await clear(item);
}

describe('SQLite in a transaction of the leyyo connection', () => {
  test('[sql-t429] a transaction of the connection covers the statements of knex: committed with it, rolled back with it', async () => {
    const options = { file: ':memory:' };
    const database = SqlSqlite.create().configure(options).attach();
    const item = await shared(database, 'sqlite', options);
    await covers(database, item);
    await database.close();
  });

  test('[sql-t430] a knex transaction inside it is a savepoint, and outside one it is its own', async () => {
    const options = { file: ':memory:' };
    const database = SqlSqlite.create().configure(options).attach();
    const item = await shared(database, 'sqlite', options);
    await nests(database, item);
    await database.close();
  });

  test('[sql-t469] a knex transaction takes the write lock of the file when it starts, so a write after a read cannot fail for another writer; a read-only one takes none', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'leyyo-knex-lock-'));
    const options = { file: join(dir, 'app.db'), busyTimeoutMs: 0 };
    const database = SqlSqlite.create().configure(options).attach();
    const item = await shared(database, 'sqlite', options);
    // Another process, as far as SQLite is concerned; it never waits.
    const outside = new DatabaseSync(options.file);
    // Readers do not hold up a writer there, so only a write lock refuses its write.
    outside.exec('PRAGMA journal_mode = WAL');
    const write = (id: number): void => {
      outside.prepare("INSERT INTO knex_tx_note (id, title) VALUES (?, 'outside')").run(id);
    };
    try {
      await item.native.transaction(async (trx) => {
        await trx('knex_tx_note').select('id');
        assert.throws(() => {
          write(1);
        }, /database is locked/);
        await trx('knex_tx_note').insert({ id: 2, title: 'knex' });
      });
      await item.native.transaction(
        (trx) => {
          write(3);
          return trx('knex_tx_note').select('id');
        },
        { readOnly: true },
      );
      // A start that finds the lock taken rejects, runs nothing and gives the connection back.
      outside.exec('BEGIN IMMEDIATE');
      await assert.rejects(
        item.native.transaction((trx) => trx('knex_tx_note').insert({ id: 4, title: 'knex' })),
        /database is locked/,
      );
      outside.exec('COMMIT');
      testMatch.same(await idsOf(item), [2, 3]);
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
      package: '@leyyo/sql-knex',
      target: 'PostgreSQL 16 (postgres:16-alpine)',
      kind: 'container',
    });
    test('[sql-t431] a transaction of the connection covers the statements of knex: committed with it, rolled back with it', async () => {
      const options = server('SQL_POSTGRES');
      const database = SqlPostgres.create().configure(options).attach();
      const item = await shared(database, 'postgres', options);
      await covers(database, item);
      await database.close();
    });

    test('[sql-t432] a knex transaction inside it is a savepoint, and outside one it is its own', async () => {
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
      package: '@leyyo/sql-knex',
      target: 'MySQL 8.4 (mysql:8.4)',
      kind: 'container',
    });
    test('[sql-t433] a transaction of the connection covers the statements of knex, and a knex transaction inside it is a savepoint', async () => {
      const options = server('SQL_MYSQL');
      const database = SqlMysql.create().configure(options).attach();
      const item = await shared(database, 'mysql', options);
      await covers(database, item);
      await clear(item);
      await nests(database, item);
      await database.close();
    });

    test('[sql-t504] a deadlock knex hears ends the transaction it joined: nothing after it is kept', async () => {
      const options = server('SQL_MYSQL');
      const database = SqlMysql.create().configure(options).attach();
      const item = await shared(database, 'mysql', options);
      await database.execute("INSERT INTO knex_tx_note (id, title) VALUES (1, 'a'), (2, 'b')");
      const touch = (id: number): Promise<unknown> =>
        database.execute(`UPDATE knex_tx_note SET title = 'other' WHERE id = ${String(id)}`);
      const held = Promise.withResolvers<undefined>();
      const other = Promise.withResolvers<undefined>();
      // The larger transaction: MySQL rolls the smaller one back.
      const winner = database.transaction(async () => {
        await database.execute(
          "INSERT INTO knex_tx_note (id, title) VALUES (11, 'w'), (12, 'w'), (13, 'w'), (14, 'w')",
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
          Promise.resolve(item.native('knex_tx_note').where({ id: 2 }).update({ title: 'x' })),
          { errno: 1213 },
        );
        await assert.rejects(
          Promise.resolve(item.native('knex_tx_note').insert({ id: 21, title: 'x' })),
          { errno: 1213 },
        );
        await assert.rejects(
          database.execute("INSERT INTO knex_tx_note (id, title) VALUES (22, 'x')"),
          SqlDeadlockError,
        );
      });
      await assert.rejects(loser, SqlDeadlockError);
      await winner;
      testMatch.same(await idsOf(item), [1, 2, 11, 12, 13, 14]);
      await database.close();
    });

    test('[sql-t507] a deadlock a stream hears ends the joined transaction too, and no stream runs after it', async () => {
      const options = server('SQL_MYSQL');
      const database = SqlMysql.create().configure(options).attach();
      const item = await shared(database, 'mysql', options);
      await database.execute("INSERT INTO knex_tx_note (id, title) VALUES (1, 'a'), (2, 'b')");
      const touch = (id: number): Promise<unknown> =>
        database.execute(`UPDATE knex_tx_note SET title = 'other' WHERE id = ${String(id)}`);
      const read = async (): Promise<void> => {
        for await (const row of item.native('knex_tx_note').where({ id: 2 }).forUpdate().stream()) {
          assert.ok(row);
        }
      };
      const held = Promise.withResolvers<undefined>();
      const other = Promise.withResolvers<undefined>();
      const winner = database.transaction(async () => {
        await database.execute(
          "INSERT INTO knex_tx_note (id, title) VALUES (11, 'w'), (12, 'w'), (13, 'w'), (14, 'w')",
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
          database.execute("INSERT INTO knex_tx_note (id, title) VALUES (22, 'x')"),
          SqlDeadlockError,
        );
      });
      await assert.rejects(loser, SqlDeadlockError);
      await winner;
      testMatch.same(await idsOf(item), [1, 2, 11, 12, 13, 14]);
      await database.close();
    });
  },
);

describe.skipIf(env['SQL_MSSQL_HOST'] === undefined)(
  'SQL Server in a transaction of the leyyo connection',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/sql-knex',
      target: 'SQL Server 2025 (mcr.microsoft.com/mssql/server:2025-latest)',
      kind: 'container',
    });
    test('[sql-t435] a transaction of the connection covers the statements of knex, and a knex transaction inside it is a savepoint', async () => {
      // On loopback, without TLS: the test container's certificate is self-signed.
      const options = { ...server('SQL_MSSQL'), ssl: false };
      const database = SqlMssql.create().configure(options).attach();
      const item = await shared(database, 'mssql', options);
      await covers(database, item);
      await clear(item);
      await nests(database, item);
      await database.close();
    });
  },
);

describe.skipIf(env['SQL_ORACLE_HOST'] === undefined)(
  'Oracle in a transaction of the leyyo connection',
  () => {
    vitestKit.useRealRun({
      package: '@leyyo/sql-knex',
      target: 'Oracle Database 23ai Free (gvenzl/oracle-free:23-slim)',
      kind: 'container',
    });
    test('[sql-t436] a transaction of the connection covers the statements of knex, and a knex transaction inside it is a savepoint', async () => {
      const options = server('SQL_ORACLE');
      const database = SqlOracle.create().configure(options).attach();
      const item = await shared(database, 'oracle', options);
      await covers(database, item);
      await clear(item);
      await nests(database, item);
      await database.close();
    });
  },
);
