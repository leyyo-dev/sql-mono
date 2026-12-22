import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { sqls, type SqlBase, type SqlServerOptions } from '@leyyo/sql';
import { knexes, SqlKnex, SqlKnexHost, type SqlKnexType } from '@leyyo/sql-knex';
import { SqlMysql } from '@leyyo/sql-mysql';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { SqlSqlite } from '@leyyo/sql-sqlite';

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

/** The ids in the table, in order, read outside any transaction. */
async function idsOf(database: SqlBase): Promise<number[]> {
  const { rows } = await database.execute<{ id: number }>(
    'SELECT id FROM knex_tx_note ORDER BY id',
  );
  return rows.map((r) => r.id);
}

/** The attached connection and a knex instance sharing it, with an empty table. */
async function shared(database: SqlBase, type: SqlKnexType, options: object): Promise<SqlKnex> {
  await database.connect();
  const item = SqlKnex.create()
    .configure(type, options as never)
    .attach();
  await new SqlKnexHost().resolve();
  assert.equal(item.isOwned, false);
  await database.execute(
    'CREATE TABLE IF NOT EXISTS knex_tx_note (id INTEGER PRIMARY KEY, title VARCHAR(64) NOT NULL)',
  );
  await database.execute('DELETE FROM knex_tx_note');
  return item;
}

/** A transaction of the connection covers the statements of knex: both ends. */
async function covers(database: SqlBase, item: SqlKnex): Promise<void> {
  await assert.rejects(
    database.transaction(async () => {
      await database.execute("INSERT INTO knex_tx_note (id, title) VALUES (1, 'own')");
      await item.native('knex_tx_note').insert({ id: 2, title: 'knex' });
      // knex reads what the transaction wrote: it runs on its client.
      const seen = await item.native('knex_tx_note').select<{ id: number }[]>('id');
      assert.equal(seen.length, 2);
      throw new Error('roll back');
    }),
    { message: /roll back/ },
  );
  testMatch.same(await idsOf(database), []);
  await database.transaction(async () => {
    await database.execute("INSERT INTO knex_tx_note (id, title) VALUES (1, 'own')");
    await item.native('knex_tx_note').insert({ id: 2, title: 'knex' });
  });
  testMatch.same(await idsOf(database), [1, 2]);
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
  testMatch.same(await idsOf(database), [1, 3]);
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
  testMatch.same(await idsOf(database), [1, 3, 4]);
  // The client went back to the pool each time: a statement of the connection still runs.
  await database.execute('DELETE FROM knex_tx_note');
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
});

describe.skipIf(env['SQL_POSTGRES_HOST'] === undefined)(
  'PostgreSQL in a transaction of the leyyo connection',
  () => {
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
    test('[sql-t433] a transaction of the connection covers the statements of knex, and a knex transaction inside it is a savepoint', async () => {
      const options = server('SQL_MYSQL');
      const database = SqlMysql.create().configure(options).attach();
      const item = await shared(database, 'mysql', options);
      await covers(database, item);
      await database.execute('DELETE FROM knex_tx_note');
      await nests(database, item);
      await database.close();
    });
  },
);
