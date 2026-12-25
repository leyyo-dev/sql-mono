import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, packageGuard, registry, Sealed } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  SqlDuplicateError,
  SqlHost,
  SqlIntegrityError,
  SqlRaisedError,
  sqls,
  SqlTimeoutError,
  SqlUnavailableError,
  Transactional,
  type SqlNativeTransaction,
} from '@leyyo/sql';
import { sqlSuite } from '@leyyo/sql-testing';
import { SQL_SQLITE_CONFIG, SqlSqlite, SqlSqliteConfig } from '@leyyo/sql-sqlite';
import type { DatabaseSync } from 'node:sqlite';
import { attachHere, createHere } from './fixtures/attacher.ts';

// SQLite runs in memory, so the shared suite always runs.
sqlSuite(2, {
  attach: (name, uniques) =>
    SqlSqlite.create(name)
      .configure({ file: ':memory:' })
      .uniques(uniques ?? {})
      .attach(),
  insertNative: (native, t, id, name) =>
    Promise.resolve(
      (native as DatabaseSync).prepare(`INSERT INTO ${t} (id, name) VALUES (?, ?)`).run(id, name),
    ),
  dialect: {
    create: (t) => `CREATE TABLE ${t} (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)`,
    drop: (t) => `DROP TABLE ${t}`,
    insert: (t) => `INSERT INTO ${t} (id, name) VALUES (?, ?)`,
    selectAll: (t) => `SELECT id, name FROM ${t} ORDER BY id`,
    rename: (t) => `UPDATE ${t} SET name = ?2 WHERE id = ?1`,
    params: (id, name) => [id, name],
    readOnly: 'refuses-writes',
    fields: 'reported',
  },
});

describe('SQLite', () => {
  afterEach(() => {
    sqls.$testReset();
    config.$testReset();
  });

  test('[sql-t363] close rejects pending SQLite acquisitions and reopen has a fresh queue', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:', acquireTimeoutMs: 0 }).attach();
    await db.connect();
    const lease = await db.lease();
    const statement = db.execute('SELECT 1').catch((e: unknown) => e);
    const waitingLease = db.lease().catch((e: unknown) => e);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      await db.close();
      const { promise: deadline, resolve } = Promise.withResolvers<string>();
      const timer = setTimeout(() => {
        resolve('still waiting');
      }, 100);
      try {
        assert.ok((await Promise.race([statement, deadline])) instanceof SqlUnavailableError);
        assert.ok((await Promise.race([waitingLease, deadline])) instanceof SqlUnavailableError);
        await db.connect();
        const query = db.execute<{ value: number }>('SELECT 2 AS value');
        assert.equal(
          await Promise.race([query.then((result) => result.rows[0]?.value), deadline]),
          2,
        );
      } finally {
        clearTimeout(timer);
      }
    } finally {
      lease.release();
      await Promise.allSettled([statement, waitingLease]);
      await db.close();
    }
  });

  test('[sql-t260] takes named parameters', async () => {
    const db = SqlSqlite.create('named').configure({ file: ':memory:' }).attach();
    await db.connect();
    const result = await db.execute<{ total: number }>('SELECT :a + :b AS total', { a: 1, b: 2 });
    testMatch.same(result.rows, [{ total: 3 }]);
    await db.close();
  });

  test('[sql-t388] an insert tells the rowid it made; an update and an insert of nothing do not', async () => {
    const db = SqlSqlite.create('ids').configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)');
    const first = await db.execute("/* seed */ INSERT INTO items (name) VALUES ('a')");
    assert.equal(first.insertId, 1);
    const second = await db.execute('insert into items (name) values (?)', ['b']);
    assert.equal(second.insertId, 2);
    const updated = await db.execute("UPDATE items SET name = 'c' WHERE id = 1");
    assert.equal('insertId' in updated, false);
    const none = await db.execute('INSERT INTO items (name) SELECT name FROM items WHERE id = 9');
    assert.equal('insertId' in none, false);
    await db.close();
  });

  test('[sql-t261] RAISE in a trigger is SqlRaisedError with its message', async () => {
    const db = SqlSqlite.create('raised').configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (n INTEGER)');
    await db.execute(
      "CREATE TRIGGER t_check BEFORE INSERT ON t WHEN NEW.n < 0 BEGIN SELECT RAISE(ABORT, 'n is negative'); END",
    );
    const error = await testTool.rejectionOf(db.execute('INSERT INTO t (n) VALUES (?)', [-1]));
    assert.ok(error instanceof SqlRaisedError);
    assert.equal(error.message, 'n is negative');
    await db.close();
  });

  test('[sql-t262] reads SQL_SQLITE_* through its config at bootstrap', async () => {
    const db = SqlSqlite.create().configure(SQL_SQLITE_CONFIG).attach();
    const reports = SqlSqlite.create('reports').configure(SQL_SQLITE_CONFIG).attach();
    const values: Record<string, string> = {
      SQL_SQLITE_FILE: ':memory:',
      SQL_SQLITE_REPORTS_FILE: ':memory:',
      SQL_SQLITE_REPORTS_IS_READ_ONLY: 'true',
      // `main` opens on its first statement; `reports` at start, through its own key.
      SQL_SQLITE_REPORTS_EAGER: 'true',
    };
    config.load({
      sources: [testTool.source(values, 'env')],
    });
    const host = new SqlHost();
    await host.connect();
    testMatch.same((await db.execute<{ one: number }>('SELECT 1 AS one')).rows, [{ one: 1 }]);
    assert.equal(reports.isConnected, true);
    await host.close();
  });

  test('[sql-t263] a statement outside waits for the transaction holding the connection', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const running = testTool.rejectionOf(
      db.transaction(async (tx) => {
        await tx.execute('INSERT INTO t (id) VALUES (1)');
        await testTool.settle(10);
        throw new SqlRaisedError('stop');
      }),
    );
    const outside = db.execute('INSERT INTO t (id) VALUES (2)');
    assert.ok((await running) instanceof SqlRaisedError);
    await outside;
    testMatch.same((await db.execute<{ id: number }>('SELECT id FROM t')).rows, [{ id: 2 }]);
    await db.close();
  });

  test('[sql-t264] a lease holds the connection until it is released, once', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const lease = await db.lease();
    assert.equal(lease.native, db.native);
    lease.native.exec('BEGIN');
    const outside = db.execute('INSERT INTO t (id) VALUES (2)');
    lease.native.exec('INSERT INTO t (id) VALUES (1)');
    lease.native.exec('ROLLBACK');
    lease.release();
    lease.release();
    await outside;
    testMatch.same((await db.execute<{ id: number }>('SELECT id FROM t')).rows, [{ id: 2 }]);
    await db.close();
    await assert.rejects(db.lease(), testMatch.error({ code: 'leyyo.sql.not-open' }));
  });

  test('[sql-t265] a statement of the connection inside its own transaction joins it; one outside it is a developer error', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.execute('INSERT INTO t (id) VALUES (1)');
        await db.execute('INSERT INTO t (id) VALUES (2)');
        throw new SqlRaisedError('stop');
      }),
      SqlRaisedError,
    );
    testMatch.same((await db.execute<{ id: number }>('SELECT id FROM t')).rows, []);
    class Outside {
      @Transactional({ propagation: 'not-supported' })
      async log(): Promise<void> {
        await db.execute('INSERT INTO t (id) VALUES (3)');
      }
    }
    // The only connection is the transaction's: a statement outside it would wait forever.
    const failed = await testTool.rejectionOf(db.transaction(() => new Outside().log()));
    testMatch.like(failed, { code: 'leyyo.sql.sqlite.statement-in-transaction' });
    await db.close();
  });

  test('[sql-t391] @Transactional nested runs after a savepoint inside a transaction, and opens one outside', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    class Orders {
      @Transactional({ propagation: 'nested' })
      async line(id: number, shouldFail: boolean): Promise<void> {
        await db.execute('INSERT INTO t (id) VALUES (?)', [id]);
        if (shouldFail) {
          throw new SqlRaisedError('stop');
        }
      }

      @Transactional()
      async place(): Promise<void> {
        await db.execute('INSERT INTO t (id) VALUES (1)');
        await this.line(2, true).catch(() => undefined);
        await this.line(3, false);
      }
    }
    await new Orders().place();
    await new Orders().line(4, false);
    await assert.rejects(new Orders().line(5, true), SqlRaisedError);
    const rows = await db.execute<{ id: number }>('SELECT id FROM t ORDER BY id');
    testMatch.same(
      rows.rows.map((r) => r.id),
      [1, 3, 4],
    );
    await db.close();
  });

  test('[sql-t266] a busy or locked database is a timeout of the statement, not a lost connection', () => {
    const db = SqlSqlite.create('busy').configure({ file: ':memory:' }).attach();
    const sqliteError = (errcode: number): Error =>
      Object.assign(new Error('database is locked'), { errcode });
    assert.ok(db.mapError(sqliteError(5)) instanceof SqlTimeoutError);
    assert.ok(db.mapError(sqliteError(6)) instanceof SqlTimeoutError);
    assert.ok(db.mapError(sqliteError(14)) instanceof SqlUnavailableError);
  });

  test('[sql-t267] a taken key is SqlDuplicateError (409); a foreign key, check or NOT NULL is SqlIntegrityError (422)', async () => {
    const db = SqlSqlite.create('keys').configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE p (id INTEGER PRIMARY KEY)');
    await db.execute(
      'CREATE TABLE c (id INTEGER PRIMARY KEY, pid INTEGER REFERENCES p (id), ' +
        'n INTEGER CHECK (n > 0), u TEXT UNIQUE, v TEXT NOT NULL)',
    );
    await db.execute('INSERT INTO p (id) VALUES (1)');
    await db.execute("INSERT INTO c (id, pid, n, u, v) VALUES (1, 1, 1, 'a', 'x')");
    const fail = (sql: string): Promise<unknown> => testTool.rejectionOf(db.execute(sql));
    assert.ok((await fail("INSERT INTO c (id, v) VALUES (1, 'x')")) instanceof SqlDuplicateError);
    assert.ok(
      (await fail("INSERT INTO c (id, u, v) VALUES (2, 'a', 'x')")) instanceof SqlDuplicateError,
    );
    assert.ok(
      (await fail("INSERT INTO c (id, pid, v) VALUES (3, 9, 'x')")) instanceof SqlIntegrityError,
    );
    assert.ok(
      (await fail("INSERT INTO c (id, n, v) VALUES (4, 0, 'x')")) instanceof SqlIntegrityError,
    );
    assert.ok((await fail('INSERT INTO c (id) VALUES (5)')) instanceof SqlIntegrityError);
    await db.close();
  });

  test('[sql-t288] a taken key names its table and columns, or the index of an expression; never the values', async () => {
    const db = SqlSqlite.create('fields')
      .configure({ file: ':memory:' })
      .uniques({ ux_lower: ['nick'] })
      .attach();
    await db.connect();
    await db.execute(
      'CREATE TABLE users (id INTEGER PRIMARY KEY, org INTEGER, email TEXT, nick TEXT, UNIQUE (org, email))',
    );
    await db.execute('CREATE UNIQUE INDEX ux_lower ON users (lower(nick))');
    await db.execute(
      "INSERT INTO users (id, org, email, nick) VALUES (1, 1, 'ann@example.com', 'Ann')",
    );
    const fail = async (sql: string): Promise<SqlDuplicateError> => {
      const error = await testTool.rejectionOf(db.execute(sql));
      assert.ok(error instanceof SqlDuplicateError);
      return error;
    };
    const pair = await fail("INSERT INTO users (id, org, email) VALUES (2, 1, 'ann@example.com')");
    testMatch.like(pair.params, { table: 'users', fields: ['org', 'email'] });
    assert.ok(!JSON.stringify(pair.params).includes('ann@'));
    testMatch.same((await fail("INSERT INTO users (id, email) VALUES (1, 'x')")).fields, ['id']);
    const lower = await fail("INSERT INTO users (id, nick) VALUES (3, 'ANN')");
    testMatch.like(lower.params, { constraint: 'ux_lower', fields: ['nick'] });
    await db.close();
  });

  test('[sql-t289] the uniques of a setup are given once', () => {
    const setup = SqlSqlite.create('once').configure({ file: ':memory:' }).uniques({});
    assert.throws(
      () => setup.uniques({ uq_x: ['x'] }),
      testMatch.error({ code: 'leyyo.core.setup.repeated-option' }),
    );
  });

  test('[sql-t268] the connection fields are sealed (dsr.9.1)', () => {
    const isSealed = (field: string): boolean =>
      registry
        .decoratorsOf(SqlSqliteConfig, { member: field })
        .some((e) => e.def.isA(registry.get(Sealed)));
    for (const field of ['file', 'isReadOnly']) {
      assert.equal(isSealed(field), true, field);
    }
  });

  test('[sql-t269] a connection created or attached by the code of another package is refused; the application may', () => {
    packageGuard.register(
      '@test/sql-attacher',
      new URL('./fixtures/attacher.ts', import.meta.url).href,
    );
    try {
      assert.throws(
        () => createHere('from-lib'),
        testMatch.error({ code: 'leyyo.core.pool.attach-from-package' }),
      );
      sqls.$testReset();
      assert.throws(
        () => attachHere(SqlSqlite.create('lent').configure({ file: ':memory:' })),
        testMatch.error({ code: 'leyyo.core.pool.attach-from-package' }),
      );
      sqls.$testReset();
      assert.equal(SqlSqlite.create('own').configure({ file: ':memory:' }).attach().name, 'own');
    } finally {
      packageGuard.$testReset('@test/sql-attacher');
    }
  });

  test('[sql-t270] a statement behind a lease that never ends fails within acquireTimeoutMs; the queue goes on', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:', acquireTimeoutMs: 50 }).attach();
    await db.connect();
    const lease = await db.lease();
    const startedAt = Date.now();
    const error = await testTool.rejectionOf(db.execute('SELECT 1'));
    assert.ok(error instanceof SqlTimeoutError);
    testMatch.like(error.params, {
      op: 'acquire',
      acquireTimeoutMs: 50,
    });
    assert.ok(Date.now() - startedAt < 1000);
    // A caller that gave up passes its turn on: the one behind it runs once the lease ends.
    const behind = db.execute<{ one: number }>('SELECT 1 AS one');
    lease.release();
    testMatch.same((await behind).rows, [{ one: 1 }]);
    await db.close();
  });

  test('[sql-t351] a write whose caller gave up waiting never runs after it', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:', acquireTimeoutMs: 50 }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const lease = await db.lease();
    await assert.rejects(db.execute('INSERT INTO t (id) VALUES (1)'), SqlTimeoutError);
    lease.release();
    await testTool.settle(100);
    testMatch.same((await db.execute('SELECT id FROM t')).rows, []);
    await db.close();
  });

  test('[sql-t342] every isolation level runs as serializable: BEGIN IMMEDIATE, never refused; a read-only transaction is a plain BEGIN', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const exec = vi.spyOn(db.native, 'exec');
    const levels = [
      'read-uncommitted',
      'read-committed',
      'repeatable-read',
      'serializable',
    ] as const;
    for (const [index, isolation] of levels.entries()) {
      await db.transaction((tx) => tx.execute('INSERT INTO t (id) VALUES (?)', [index]), {
        isolation,
      });
    }
    await db.transaction((tx) => tx.execute('SELECT id FROM t'), { isReadOnly: true });
    testMatch.same((await db.execute('SELECT id FROM t ORDER BY id')).rows, [
      { id: 0 },
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ]);
    testMatch.same(
      exec.mock.calls.map((c) => c[0]).filter((sql) => sql.startsWith('BEGIN')),
      [...levels.map(() => 'BEGIN IMMEDIATE'), 'BEGIN'],
    );
    exec.mockRestore();
    await db.close();
  });

  test('[sql-t271] a stream nobody reads frees the connection after streamIdleTimeoutMs', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:', streamIdleTimeoutMs: 30 }).attach();
    await db.connect();
    const rows = db.stream('SELECT 1 AS id UNION ALL SELECT 2')[Symbol.asyncIterator]();
    await rows.next();
    // Before the fix this waited for the stream forever.
    testMatch.same((await db.execute<{ one: number }>('SELECT 1 AS one')).rows, [{ one: 1 }]);
    await assert.rejects(rows.next(), SqlTimeoutError);
    await db.close();
  });

  test('[sql-t272] the config gives the default timeouts: 60 s for the connection and for a stream', async () => {
    const db = SqlSqlite.create().configure(SQL_SQLITE_CONFIG).attach();
    config.load({
      sources: [testTool.source({ SQL_SQLITE_FILE: ':memory:', SQL_SQLITE_EAGER: 'true' }, 'env')],
    });
    testMatch.like(config.get(SqlSqliteConfig), {
      acquireTimeoutMs: 60_000,
      streamIdleTimeoutMs: 60_000,
    });
    const host = new SqlHost();
    await host.connect();
    assert.equal(db.isConnected, true);
    await host.close();
  });

  test('[sql-t273] a COMMIT SQLite refuses keeps the connection until the rollback, so a statement waiting behind it is never lost with it', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('PRAGMA foreign_keys = ON');
    await db.execute('CREATE TABLE parent (id INTEGER PRIMARY KEY)');
    await db.execute(
      'CREATE TABLE child (id INTEGER PRIMARY KEY, parent INTEGER REFERENCES parent (id) DEFERRABLE INITIALLY DEFERRED)',
    );
    await db.execute('CREATE TABLE other (id INTEGER PRIMARY KEY)');
    const internals = db as unknown as {
      begin(native: unknown, options: object): Promise<SqlNativeTransaction>;
    };
    const tx = await internals.begin.call(db, db.native, {});
    await tx.run('INSERT INTO child (id, parent) VALUES (1, 99)');
    // The deferred foreign key fails at COMMIT; SQLite keeps the transaction open then.
    await assert.rejects(tx.commit());
    let isDone = false;
    const outside = db.execute('INSERT INTO other (id) VALUES (1)').then(() => {
      isDone = true;
    });
    await testTool.settle(20);
    assert.equal(isDone, false);
    await tx.rollback();
    await outside;
    assert.equal(db.native.isTransaction, false);
    // Through transaction(...): the work's write is rolled back, the one queued behind it stays.
    const failed = testTool.rejectionOf(
      db.transaction((t) => t.execute('INSERT INTO child (id, parent) VALUES (2, 99)')),
    );
    const queued = db.execute('INSERT INTO other (id) VALUES (2)');
    assert.ok((await failed) instanceof SqlIntegrityError);
    await queued;
    testMatch.same((await db.execute('SELECT id FROM child')).rows, []);
    testMatch.same((await db.execute('SELECT id FROM other ORDER BY id')).rows, [
      { id: 1 },
      { id: 2 },
    ]);
    await db.close();
  });
});

describe('settings out of range', () => {
  afterEach(() => {
    sqls.$testReset();
    config.$testReset();
  });

  test('[sql-t274] a time outside 0..2147483647 ms, a fraction or a negative count is refused in the options and at the config load', () => {
    for (const options of [
      { acquireTimeoutMs: -1 },
      { acquireTimeoutMs: 2_147_483_648 },
      { streamIdleTimeoutMs: 1.5 },
      { streamIdleTimeoutMs: Number.POSITIVE_INFINITY },
    ]) {
      assert.throws(
        () =>
          SqlSqlite.create('bad')
            .configure({ ...{ file: ':memory:' }, ...options })
            .attach(),
        testMatch.error({ code: 'leyyo.sql.invalid-options' }),
        JSON.stringify(options),
      );
      sqls.$testReset();
    }
    assert.ok(
      SqlSqlite.create('edge')
        .configure({
          ...{ file: ':memory:' },
          ...{ acquireTimeoutMs: 0, streamIdleTimeoutMs: 2_147_483_647 },
        })
        .attach(),
    );
    config.load({
      sources: [
        testTool.source(
          { ...{ SQL_SQLITE_FILE: ':memory:' }, SQL_SQLITE_ACQUIRE_TIMEOUT_MS: '2147483648' },
          'env',
        ),
      ],
    });
    assert.throws(() => config.get(SqlSqliteConfig));
  });
});

describe('@Transactional', () => {
  afterEach(() => {
    sqls.$testReset();
  });

  /** A repository that knows no transaction: it runs its statements on the connection. */
  class OrderRepo {
    insert(id: number): Promise<unknown> {
      return sqls.get().execute('INSERT INTO t (id) VALUES (?)', [id]);
    }
  }

  class OrderService {
    readonly repo = new OrderRepo();

    @Transactional()
    async placeTwo(fail: boolean): Promise<void> {
      await this.repo.insert(1);
      await this.inner(fail);
    }

    @Transactional()
    async inner(fail: boolean): Promise<void> {
      await this.repo.insert(2);
      if (fail) {
        throw new SqlRaisedError('stop');
      }
    }

    @Transactional({ propagation: 'mandatory' })
    async needsOne(): Promise<void> {
      await this.repo.insert(3);
    }

    @Transactional({ propagation: 'never' })
    async refusesOne(): Promise<void> {
      await this.repo.insert(4);
    }

    @Transactional()
    async callsRefusing(): Promise<void> {
      await this.refusesOne();
    }

    @Transactional({ propagation: 'supports' })
    async either(): Promise<void> {
      await this.repo.insert(5);
    }
  }

  const ids = async (): Promise<number[]> =>
    (await sqls.get().execute<{ id: number }>('SELECT id FROM t ORDER BY id')).rows.map(
      (r) => r.id,
    );

  test('[sql-t275] the statements of the repositories join the method’s transaction; an inner one joins it too', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const service = new OrderService();
    await assert.rejects(service.placeTwo(true), SqlRaisedError);
    testMatch.same(await ids(), []);
    await service.placeTwo(false);
    testMatch.same(await ids(), [1, 2]);
    await db.close();
  });

  test('[sql-t276] mandatory needs an open transaction, never refuses one, supports takes either', async () => {
    const db = SqlSqlite.create().configure({ file: ':memory:' }).attach();
    await db.connect();
    await db.execute('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    const service = new OrderService();
    assert.equal(
      ((await testTool.rejectionOf(service.needsOne())) as { code?: string }).code,
      'leyyo.sql.transaction-required',
    );
    await service.refusesOne();
    assert.equal(
      ((await testTool.rejectionOf(service.callsRefusing())) as { code?: string }).code,
      'leyyo.sql.transaction-refused',
    );
    await service.either();
    testMatch.same(await ids(), [4, 5]);
    await db.close();
  });
});

test('[sql-t496] comments before a statement cost nothing, however many', async () => {
  const db = SqlSqlite.create('comments').configure({ file: ':memory:' }).attach();
  await db.connect();
  await db.execute('CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER)');
  const comments = '/**/'.repeat(28);
  assert.equal((await db.execute(`${comments} INSERT INTO t (n) VALUES (1)`)).insertId, 1);
  const startedAt = performance.now();
  await db.execute(`${comments} UPDATE t SET n = 2`);
  assert.ok(performance.now() - startedAt < 200);
  await db.close();
  sqls.$testReset();
});
