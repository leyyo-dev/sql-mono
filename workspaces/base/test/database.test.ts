import { afterEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  config,
  ConfigLoadError,
  ConflictError,
  DeveloperError,
  errorTexts,
  Injectable,
  UnprocessableContentError,
  Logger,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { retryTool } from '@leyyo/util-retry';
import {
  InjectSql,
  SqlAuthenticationError,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlDatabaseError,
  SqlDeadlockError,
  SqlHost,
  SqlQueryError,
  SqlQuotaError,
  SqlRaisedError,
  SqlTimeoutError,
  SqlUnavailableError,
  SQL_TIMEOUT_DEFAULTS,
  sqls,
  type SqlBase,
} from '@leyyo/sql';
import {
  BareDatabase,
  FAKE_CONFIG,
  FakeConfig,
  FakeDatabase,
  fakeLibraryError,
  OtherConfig,
  OtherDatabase,
} from './fake.ts';

const FILE = { file: ':memory:' };

afterEach(() => {
  sqls.$testReset();
  config.$testReset();
});

describe('pool', () => {
  test('[sql-t42] finds an attached connection by its name, `main` without one', () => {
    const main = FakeDatabase.create().configure(FILE).attach();
    const reports = FakeDatabase.create('reports').configure(FILE).attach();
    assert.equal(main.name, 'main');
    assert.equal(sqls.get('main'), main);
    assert.equal(sqls.get(), main);
    assert.equal(sqls.get('reports'), reports);
    assert.equal(sqls.find('other'), undefined);
    testMatch.same(sqls.list(), [main, reports]);
  });

  test('[sql-t43] get throws for a missing name', () => {
    assert.equal(
      testTool.codeOf(() => sqls.get('other')),
      'leyyo.sql.not-found',
    );
  });

  test('[sql-t44] gets a connection typed by its class, and checks the class', () => {
    const main = FakeDatabase.create('main').configure(FILE).attach();
    assert.equal(sqls.get(FakeDatabase, 'main'), main);
    assert.equal(
      testTool.codeOf(() => sqls.get(OtherDatabase, 'main')),
      'leyyo.sql.wrong-class',
    );
  });

  test('[sql-t45] refuses a second connection of the same name', () => {
    FakeDatabase.create('main').configure(FILE).attach();
    assert.equal(
      testTool.codeOf(() => FakeDatabase.create('main').configure(FILE).attach()),
      'leyyo.sql.duplicate-name',
    );
  });
});

describe('setup', () => {
  test('[sql-t46] a setup is attached once', () => {
    const setup = FakeDatabase.create('a').configure(FILE);
    setup.attach();
    assert.equal(
      testTool.codeOf(() => setup.attach()),
      'leyyo.core.setup.attached',
    );
  });

  test('[sql-t47] .configure() is called once and is required', () => {
    assert.equal(
      testTool.codeOf(() => FakeDatabase.create('a').configure(FILE).configure(FILE)),
      'leyyo.core.setup.repeated-option',
    );
    assert.equal(
      testTool.codeOf(() => FakeDatabase.create('b').attach()),
      'leyyo.sql.missing-options',
    );
  });

  test('[sql-t48] a name is kebab-case', () => {
    assert.equal(
      testTool.codeOf(() => FakeDatabase.create('Main').configure(FILE).attach()),
      'leyyo.sql.invalid-name',
    );
  });

  test('[sql-t280] a setup whose attach failed reports its own error at the start, and names its driver', () => {
    assert.equal(
      testTool.codeOf(() => FakeDatabase.create('Main').configure(FILE).attach()),
      'leyyo.sql.invalid-name',
    );
    // Not `leyyo.core.setup.attached`: the failed build left the setup open.
    assert.equal(
      testTool.codeOf(() => {
        sqls.$leyyo.verify();
      }),
      'leyyo.sql.invalid-name',
    );
    sqls.$testReset();
    // The example of the fix names the driver of the config (`FakeConfig` -> `Fake`).
    const repeated = testTool.errorOf(() =>
      FakeDatabase.create('one').configure(FAKE_CONFIG).configure(FILE),
    );
    assert.match(String((repeated as DeveloperError).params['fix']), /Fake\.named\('other-name'\)/);
  });
});

describe('host', () => {
  test('[sql-t49] opens every connection at bootstrap and closes them at shutdown', async () => {
    // Eager: since sql-t304 a connection opens at bootstrap only when it is eager.
    const one = FakeDatabase.create('one')
      .configure({ ...FILE, eager: true })
      .attach();
    const two = FakeDatabase.create('two')
      .configure({ ...FILE, eager: true })
      .attach();
    const host = new SqlHost();
    await host.connect();
    testMatch.same([one.isConnected, two.isConnected], [true, true]);
    const native = one.native;
    await host.close();
    testMatch.same([one.isConnected, two.isConnected], [false, false]);
    assert.equal(native.isClosed, true);
  });

  test('[sql-t50] a setup left without attach() and its options stops the bootstrap', async () => {
    FakeDatabase.create('lost');
    await assert.rejects(new SqlHost().connect(), DeveloperError);
  });

  test('[sql-t51] a connection that cannot open stops the bootstrap with a mapped error', async () => {
    const db = FakeDatabase.create('broken')
      .configure({ ...FILE, eager: true })
      .attach();
    db.failOpen = fakeLibraryError('other', 'refused');
    const error = await testTool.rejectionOf(new SqlHost().connect());
    assert.ok(error instanceof SqlDatabaseError);
    testMatch.like(error.params, { connection: 'broken', driver: 'fake', op: 'connect' });
  });

  test('[sql-t52] a connection that fails to close is logged; the others still close', async () => {
    const one = FakeDatabase.create('one').configure(FILE).attach();
    const two = FakeDatabase.create('two').configure(FILE).attach();
    const host = new SqlHost();
    await host.connect();
    const broken = new SqlDatabaseError({ connection: 'one', driver: 'fake', op: 'close' });
    vi.spyOn(one, 'close').mockRejectedValue(broken);
    const warn = vi.fn();
    vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
      warn,
    );
    try {
      await host.close();
    } finally {
      vi.restoreAllMocks();
    }
    assert.equal(two.isConnected, false);
    testMatch.same(
      warn.mock.calls,
      testMatch.someOf([
        [
          'A SQL connection failed to close',
          broken,
          {
            connection: 'one',
            driver: 'fake',
          },
        ],
      ]),
    );
  });
});

describe('execute and errors', () => {
  test('[sql-t53] passes the statement and its parameters to the driver', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    db.native.next = { rows: [{ id: 1 }], affected: 0 };
    const result = await db.execute('SELECT id FROM t WHERE id = ?', [1]);
    testMatch.same(result, { rows: [{ id: 1 }], affected: 0 });
    testMatch.same(db.native.calls, [{ sql: 'SELECT id FROM t WHERE id = ?', params: [1] }]);
  });

  test('[sql-t54] runs nothing before connect', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await assert.rejects(db.execute('SELECT 1'), SqlUnavailableError);
    assert.equal(
      testTool.codeOf(() => db.native),
      'leyyo.sql.not-open',
    );
  });

  test('[sql-t55] maps the errors of the library, the original as the cause', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    const original = fakeLibraryError('duplicate', 'duplicate key', 'uq_name');
    db.native.next = original;
    const error = await testTool.rejectionOf(db.execute('INSERT'));
    assert.ok(error instanceof SqlDuplicateError);
    testMatch.like(error.params, {
      connection: 'main',
      driver: 'fake',
      op: 'execute',
      constraint: 'uq_name',
    });
    assert.ok(error.$causes.includes(original));
  });

  test('[sql-t386] an error the driver calls ambiguous carries isAmbiguous; the others do not', () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    const ambiguous = db.mapError(fakeLibraryError('unavailable', 'ambiguous'), 'commit');
    assert.ok(ambiguous instanceof SqlUnavailableError);
    testMatch.like(ambiguous.params, { connection: 'main', op: 'commit', isAmbiguous: true });
    const plain = db.mapError(fakeLibraryError('unavailable', 'refused'), 'connect');
    assert.equal('isAmbiguous' in plain.params, false);
  });

  test('[sql-t56] a raised error keeps the message of the database', () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    const error = db.mapError(fakeLibraryError('raised', 'stock is too low'), 'order');
    assert.ok(error instanceof SqlRaisedError);
    assert.equal(error.message, 'stock is too low');
    testMatch.like(error.params, { op: 'order' });
  });

  test('[sql-t57] an unknown error is SqlDatabaseError; an error of the platform stays', () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    assert.ok(db.mapError(fakeLibraryError('other')) instanceof SqlDatabaseError);
    const own = new SqlUnavailableError({ connection: 'x', op: 'y' });
    assert.equal(db.mapError(own), own);
  });

  test('[sql-t58] a taken key is a conflict (409); a foreign key, check or not-null failure is 422', () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    const taken = db.mapError(fakeLibraryError('duplicate', 'duplicate key', 'uq_name'));
    const broken = db.mapError(fakeLibraryError('integrity', 'fk failed', 'fk_owner'));
    assert.ok(taken instanceof SqlDuplicateError);
    assert.ok(taken instanceof ConflictError);
    assert.ok(broken instanceof SqlIntegrityError);
    assert.ok(broken instanceof UnprocessableContentError);
    assert.ok(!(broken instanceof ConflictError));
    testMatch.like(broken.params, { constraint: 'fk_owner' });
  });

  test('[sql-t475] a taken key answers a caller with no connection, constraint, table or column, while the service reads them all', () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    const taken = db.mapError(fakeLibraryError('duplicate', 'duplicate key', 'uq_name'), 'insert');
    assert.ok(taken instanceof SqlDuplicateError);
    testMatch.like(taken.params, { connection: 'main', driver: 'fake', constraint: 'uq_name' });
    assert.ok(taken.message.includes('main'));
    const json = taken.toPublicJSON();
    assert.deepEqual(json.params, { op: 'insert' });
    assert.equal(json.message, 'SQL database rejected the statement: the key is taken (insert)');
    assert.equal(errorTexts.localize(taken), json.message);
  });

  test('[sql-t476] every error class of the package keeps the same params out of an answer', () => {
    const params = {
      connection: 'main',
      driver: 'fake',
      database: 'shop',
      constraint: 'uq_name',
      table: 'users',
      fields: ['email'],
      op: 'execute',
    };
    for (const cls of [
      SqlAuthenticationError,
      SqlDatabaseError,
      SqlDeadlockError,
      SqlDuplicateError,
      SqlIntegrityError,
      SqlQueryError,
      SqlQuotaError,
      SqlRaisedError,
      SqlTimeoutError,
      SqlUnavailableError,
    ]) {
      const error = new cls(params);
      assert.deepEqual(error.toPublicJSON().params, { op: 'execute' }, cls.name);
      assert.equal(error.params['table'], 'users', cls.name);
    }
  });
});

describe('injection', () => {
  test('[sql-t59] injects a connection by its name and by its class', () => {
    @Injectable()
    class ReportService {
      @InjectSql()
      accessor main!: SqlBase;
      @InjectSql('reports')
      accessor reports!: SqlBase;
      @InjectSql(FakeDatabase, 'reports')
      accessor typed!: FakeDatabase;
      @InjectSql(OtherDatabase, 'reports')
      accessor wrong!: OtherDatabase;
    }
    const service = new ReportService();
    const main = FakeDatabase.create().configure(FILE).attach();
    const reports = FakeDatabase.create('reports').configure(FILE).attach();
    assert.equal(service.main, main);
    assert.equal(service.reports, reports);
    assert.equal(service.typed, reports);
    assert.equal(
      testTool.codeOf(() => service.wrong),
      'leyyo.sql.wrong-class',
    );
  });
});

describe('configure', () => {
  test('[sql-t60] options go to the driver as they are; .native() once', async () => {
    const db = FakeDatabase.create().configure(FILE).native({ label: 'x' }).attach();
    await db.connect();
    testMatch.same(db.opened, FILE);
    testMatch.same(db.library, { label: 'x' });
    assert.equal(
      testTool.codeOf(() => FakeDatabase.create('a').native({}).native({})),
      'leyyo.core.setup.repeated-option',
    );
  });

  test('[sql-t61] a token, the class or an arrow is read at bootstrap, after the load', async () => {
    const byToken = FakeDatabase.create().configure(FAKE_CONFIG).attach();
    const byClass = FakeDatabase.create('by-class').configure(FakeConfig).attach();
    const byArrow = FakeDatabase.create('by-arrow')
      .configure(() => FakeConfig)
      .attach();
    config.load({
      sources: [
        testTool.source(
          {
            SQLT_FAKE_FILE: 'main.db',
            SQLT_FAKE_BY_CLASS_FILE: 'class.db',
            SQLT_FAKE_BY_ARROW_FILE: 'arrow.db',
            // Every connection opens at start (the area key), so each has read its config.
            SQL_EAGER: 'true',
          },
          'env',
        ),
      ],
    });
    await new SqlHost().connect();
    testMatch.same(
      [byToken.opened?.file, byClass.opened?.file, byArrow.opened?.file],
      ['main.db', 'class.db', 'arrow.db'],
    );
  });

  test('[sql-t62] another config is refused at bootstrap; a driver without one refuses any', async () => {
    const db = FakeDatabase.create().configure(OtherConfig).attach();
    config.load({ sources: [testTool.source({ SQLT_OTHER_FILE: 'x.db' }, 'env')] });
    const error = await testTool.rejectionOf(db.connect());
    assert.ok(error instanceof DeveloperError);
    assert.equal(error.code, 'leyyo.core.config.wrong-config');
    assert.equal(
      testTool.codeOf(() => BareDatabase.create('bare').configure(FAKE_CONFIG).attach()),
      'leyyo.core.config.no-config',
    );
  });

  test('[sql-t63] a missing value of a named connection stops the bootstrap', async () => {
    FakeDatabase.create('reports').configure(FAKE_CONFIG).attach();
    config.load({ sources: [testTool.source({ SQLT_FAKE_FILE: 'main.db' }, 'env')] });
    await assert.rejects(new SqlHost().connect(), ConfigLoadError);
  });

  test('[sql-t64] create() and create("main") are the same name', () => {
    FakeDatabase.create().configure(FILE).attach();
    assert.equal(
      testTool.codeOf(() => FakeDatabase.create('main').configure(FILE).attach()),
      'leyyo.sql.duplicate-name',
    );
  });
});

describe('attach() is optional', () => {
  test('[sql-t65] configure(...) alone is attached when the host starts, in creation order', async () => {
    FakeDatabase.configure(FILE);
    FakeDatabase.named('reports').configure(FILE);
    await new SqlHost().connect();
    testMatch.same(
      sqls.list().map((d) => d.name),
      ['main', 'reports'],
    );
  });

  test('[sql-t412] a read of the pool attaches the setups left without attach(), without the host', () => {
    FakeDatabase.configure(FILE);
    FakeDatabase.named('reports').configure(FILE);
    testMatch.same(
      sqls.list().map((d) => d.name),
      ['main', 'reports'],
    );
    assert.equal(sqls.get('reports').name, 'reports');
  });

  test('[sql-t66] attach() builds the connection on its line and returns it', () => {
    const reports = FakeDatabase.named('reports').configure(FILE).attach();
    assert.equal(sqls.get('reports'), reports);
  });

  test('[sql-t67] a step after the connection is built is refused', async () => {
    const setup = FakeDatabase.configure(FILE);
    await new SqlHost().connect();
    assert.equal(
      testTool.codeOf(() => setup.native(undefined as never)),
      'leyyo.core.setup.attached',
    );
  });
});

describe('transactions, streams and batches', () => {
  test('[sql-t68] commits the work, or rolls it back and throws its error again', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    const done = await db.transaction(
      async (tx) => {
        await tx.execute('INSERT 1');
        return 'done';
      },
      { isolation: 'serializable', isReadOnly: false },
    );
    assert.equal(done, 'done');
    testMatch.same(
      db.native.calls.map((c) => c.sql),
      ['BEGIN {"isolation":"serializable","isReadOnly":false}', 'INSERT 1', 'COMMIT'],
    );
    db.native.calls.length = 0;
    db.native.next = fakeLibraryError('duplicate', 'dup');
    await assert.rejects(
      db.transaction((tx) => tx.execute('INSERT 2')),
      SqlDuplicateError,
    );
    testMatch.same(
      db.native.calls.map((c) => c.sql),
      ['BEGIN {}', 'INSERT 2', 'ROLLBACK'],
    );
  });

  test('[sql-t354] afterCommit runs its work after the commit, never after a rollback', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    const ran: string[] = [];
    await db.transaction(async (tx) => {
      tx.afterCommit(() => ran.push('first'));
      await tx.execute('INSERT 1');
      tx.afterCommit(() => ran.push('second'));
      assert.equal(ran.length, 0, 'nothing runs before the commit');
    });
    testMatch.same(ran, ['first', 'second']);
    ran.length = 0;
    await assert.rejects(
      db.transaction(async (tx) => {
        tx.afterCommit(() => ran.push('rolled back'));
        await tx.execute('INSERT 2');
        throw new TypeError('the work fails');
      }),
      TypeError,
    );
    testMatch.same(ran, []);
  });

  test('[sql-t357] activeTransaction verifies ownership and expires when callback work ends', async () => {
    const main = FakeDatabase.create().configure(FILE).attach();
    const other = FakeDatabase.create('other').configure(FILE).attach();
    await Promise.all([main.connect(), other.connect()]);
    assert.equal(main.activeTransaction(main), undefined);
    const kept = await main.transaction(async (tx) => {
      assert.equal(main.activeTransaction(tx), tx);
      assert.equal(main.activeTransaction(main), tx);
      assert.equal(main.activeTransaction({ execute: () => tx.execute('SELECT 1') }), undefined);
      assert.equal(other.activeTransaction(tx), undefined);
      await other.transaction((foreign) => {
        assert.equal(main.activeTransaction(foreign), undefined);
        assert.equal(main.activeTransaction(), tx);
        assert.equal(other.activeTransaction(other), foreign);
        return Promise.resolve();
      });
      return tx;
    });
    assert.equal(main.activeTransaction(kept), undefined);
    assert.equal(main.activeTransaction(), undefined);
    let expired: object | undefined;
    await assert.rejects(
      main.transaction((tx) => {
        expired = tx;
        return Promise.reject(new TypeError('rollback'));
      }),
      TypeError,
    );
    assert.ok(expired);
    assert.equal(main.activeTransaction(expired), undefined);
  });

  test('[sql-t419] activeNative gives the client of the open transaction, of its savepoints too, and nothing outside it', async () => {
    const main = FakeDatabase.create().configure(FILE).attach();
    const other = FakeDatabase.create('other').configure(FILE).attach();
    const client = { id: 'held by the transaction' };
    main.transactionClient = client;
    other.transactionClient = { id: 'of the other connection' };
    await Promise.all([main.connect(), other.connect()]);
    assert.equal(main.activeNative(), undefined);
    const kept = await main.transaction(async (tx) => {
      assert.equal(main.activeNative(), client);
      assert.equal(main.activeNative(tx), client);
      assert.equal(main.activeNative(main), client);
      assert.notEqual(main.activeNative(), main.native);
      assert.equal(other.activeNative(), undefined);
      assert.equal(other.activeNative(tx), undefined);
      // a joined transaction and a savepoint run on the same client
      await main.transaction((joined) => {
        assert.equal(main.activeNative(joined), client);
        return Promise.resolve();
      });
      await main.savepoint((inner) => {
        assert.notEqual(inner, tx);
        assert.equal(main.activeNative(inner), client);
        assert.equal(main.activeNative(), client);
        return Promise.resolve();
      });
      await other.transaction((foreign) => {
        assert.equal(main.activeNative(foreign), undefined);
        assert.equal(main.activeNative(), client);
        assert.equal(other.activeNative(), other.transactionClient);
        return Promise.resolve();
      });
      return tx;
    });
    assert.equal(main.activeNative(kept), undefined);
    assert.equal(main.activeNative(), undefined);
  });

  test('[sql-t420] activeNative of a driver whose transactions hold no client is a developer error, never the pool', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    assert.equal(db.activeNative(), undefined);
    const refused = await db.transaction((tx) => {
      const inside: unknown[] = [];
      for (const candidate of [db, tx]) {
        try {
          db.activeNative(candidate);
        } catch (e) {
          inside.push(e);
        }
      }
      return Promise.resolve(inside);
    });
    assert.equal(refused.length, 2);
    for (const e of refused) {
      assert.ok(e instanceof DeveloperError);
      assert.equal(e.code, 'leyyo.sql.no-transaction-native');
      testMatch.like(e.params, { connection: 'main', driver: db.tech });
    }
    assert.equal(db.activeNative(), undefined);
  });

  test('[sql-t355] a throw of afterCommit work is logged and stops neither the commit nor the rest', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    const ran: string[] = [];
    const answer = await db.transaction(async (tx) => {
      tx.afterCommit(() => {
        throw new TypeError('the work after the commit fails');
      });
      tx.afterCommit(() => ran.push('still runs'));
      await tx.execute('INSERT 1');
      return 'kept';
    });
    assert.equal(answer, 'kept');
    testMatch.same(ran, ['still runs']);
    assert.ok(db.native.calls.some((c) => c.sql === 'COMMIT'));
  });

  test('[sql-t69] a statement after the work ended is a developer error', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    let kept: { execute(sql: string): Promise<unknown> } | undefined;
    await db.transaction((tx) => {
      kept = tx;
      return Promise.resolve();
    });
    const error = await testTool.rejectionOf(() => kept?.execute('SELECT 1'));
    assert.equal((error as DeveloperError).code, 'leyyo.sql.transaction-ended');
  });

  test('[sql-t70] a conflict runs the whole work again, as many times as retries says', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    let runs = 0;
    const work = async (tx: { execute(sql: string): Promise<unknown> }): Promise<number> => {
      runs++;
      if (runs < 3) {
        db.native.next = fakeLibraryError('deadlock');
      }
      await tx.execute('UPDATE 1');
      return runs;
    };
    assert.equal(await db.transaction(work, { retries: 2 }), 3);
    runs = 0;
    await assert.rejects(db.transaction(work), SqlDeadlockError);
    assert.equal(runs, 1);
  });

  test('[sql-t71] the waits between runs are 50, 100, 200 ... ms, at most 1 s, through retryTool', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    const run = vi.spyOn(retryTool, 'run');
    try {
      await db.transaction(() => Promise.resolve(1), { retries: 7 });
      const options = run.mock.calls[0]?.[1];
      assert.ok(options !== undefined);
      testMatch.like(options, { times: 7, delayMs: 50, maxDelayMs: 1000, jitter: 0.2 });
      // The middle of the jitter is the delay itself.
      const delays = [1, 2, 3, 4, 5, 6, 7].map((i) => retryTool.delayOf(options, i, () => 0.5));
      testMatch.same(delays, [50, 100, 200, 400, 800, 1000, 1000]);
      const isRetryable = options.isRetryable;
      assert.ok(isRetryable !== undefined);
      assert.equal(isRetryable(new SqlDeadlockError({ connection: 'x', op: 'y' })), true);
      assert.equal(isRetryable(new SqlDuplicateError({ connection: 'x', op: 'y' })), false);
    } finally {
      run.mockRestore();
    }
  });

  test('[sql-t72] the signal of the options ends the waits with the last conflict', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    let runs = 0;
    const controller = new AbortController();
    const work = async (tx: { execute(sql: string): Promise<unknown> }): Promise<void> => {
      runs++;
      db.native.next = fakeLibraryError('deadlock');
      await tx.execute('UPDATE 1');
    };
    const started = Date.now();
    const running = db.transaction(work, { retries: 50, signal: controller.signal });
    await testTool.settle(5);
    controller.abort();
    await assert.rejects(running, SqlDeadlockError);
    assert.equal(runs, 1);
    assert.ok(Date.now() - started < 500);
    // Aborted before the first run: the work never runs.
    runs = 0;
    await assert.rejects(db.transaction(work, { signal: controller.signal }));
    assert.equal(runs, 0);
  });

  test('[sql-t73] a batch runs every set in one transaction; a stream gives the rows', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    testMatch.same(await db.batch('INSERT ?', [[1], [2], [3]]), { affected: 0 });
    testMatch.same(
      db.native.calls.map((c) => c.sql),
      ['BEGIN {}', 'INSERT ?', 'INSERT ?', 'INSERT ?', 'COMMIT'],
    );
    testMatch.same(await db.batch('INSERT ?', []), { affected: 0 });
    db.native.next = { rows: [{ id: 1 }, { id: 2 }], affected: 0 };
    const rows: unknown[] = [];
    for await (const row of db.stream('SELECT id')) {
      rows.push(row);
    }
    testMatch.same(rows, [{ id: 1 }, { id: 2 }]);
  });

  test('[sql-t511] rootTransaction is the outermost transaction in every savepoint of it, and ends with it', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    assert.equal(db.rootTransaction(), undefined);
    await db.transaction(async (tx) => {
      assert.equal(db.rootTransaction(), tx);
      const ended = await db.savepoint(async (outer) => {
        assert.equal(db.rootTransaction(), tx);
        await db.savepoint((inner) => {
          assert.notEqual(inner, outer);
          assert.equal(db.rootTransaction(), tx);
          assert.equal(db.rootTransaction(inner), tx);
          return Promise.resolve();
        });
        return outer;
      });
      assert.equal(db.rootTransaction(ended), undefined);
      await db.outsideTransaction(async () => {
        assert.equal(db.rootTransaction(), undefined);
        await db.transaction((other) => {
          assert.equal(db.rootTransaction(), other);
          return Promise.resolve();
        });
      });
    });
    assert.equal(db.rootTransaction(), undefined);
  });

  test('[sql-t502] outsideTransaction runs its statements outside the open one, and a transaction inside is a new one', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    const own = new TypeError('a bug of the work');
    const thrown = await testTool.rejectionOf(
      db.transaction(async (tx) => {
        assert.equal(db.activeTransaction(), tx);
        const answer = await db.outsideTransaction(async () => {
          assert.equal(db.activeTransaction(), undefined);
          await db.execute('KEPT');
          await db.transaction(async (inner) => {
            assert.notEqual(inner, tx);
            await inner.execute('KEPT TOO');
          });
          return 'done';
        });
        assert.equal(answer, 'done');
        assert.equal(db.activeTransaction(), tx);
        throw own;
      }),
    );
    assert.equal(thrown, own);
    testMatch.same(
      db.native.calls.map((c) => c.sql),
      ['BEGIN {}', 'KEPT', 'BEGIN {}', 'KEPT TOO', 'COMMIT', 'ROLLBACK'],
    );
    assert.equal(await db.outsideTransaction(() => Promise.resolve(1)), 1);
  });

  test('[sql-t514] open transactions leave one connection of the pool free; the next ones wait in order, the work beside an open one never', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    db.poolMax = 3;
    await db.connect();
    const gates = [1, 2, 3, 4].map(() => Promise.withResolvers<undefined>());
    const begun: number[] = [];
    const all = gates.map((gate, index) =>
      db.transaction(async () => {
        begun.push(index);
        await gate.promise;
        if (index === 0) {
          // The two turns are taken, so these need the connection that is left.
          await db.outsideTransaction(() => db.transaction((tx) => tx.execute('BESIDE')));
        }
      }),
    );
    await testTool.settle(20);
    assert.deepEqual(begun, [0, 1]);
    gates[0]?.resolve(undefined);
    await all[0];
    await testTool.settle(20);
    assert.ok(db.native.calls.some((c) => c.sql === 'BESIDE'));
    assert.deepEqual(begun, [0, 1, 2]);
    gates[1]?.resolve(undefined);
    await testTool.settle(20);
    assert.deepEqual(begun, [0, 1, 2, 3]);
    gates[2]?.resolve(undefined);
    gates[3]?.resolve(undefined);
    await Promise.all(all);
  });

  test('[sql-t515] a transaction without a turn in time is SqlTimeoutError and leaves the queue; one that fails gives its turn back', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    db.poolMax = 2;
    db.acquireMs = 30;
    await db.connect();
    const gate = Promise.withResolvers<undefined>();
    const own = new TypeError('a bug of the work');
    const first = testTool.rejectionOf(
      db.transaction(async () => {
        await gate.promise;
        throw own;
      }),
    );
    const late = await testTool.rejectionOf(db.transaction(() => Promise.resolve()));
    assert.ok(late instanceof SqlTimeoutError);
    testMatch.like(late.params, { op: 'acquire', acquireTimeoutMs: 30 });
    gate.resolve(undefined);
    assert.equal(await first, own);
    assert.equal(await db.transaction(() => Promise.resolve('next')), 'next');
  });

  test('[sql-t516] a pool of one connection has none to leave, and work that outlives its transaction waits like any other', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    db.poolMax = 1;
    db.acquireMs = 30;
    await db.connect();
    assert.equal(await db.transaction(() => Promise.resolve('alone')), 'alone');

    db.poolMax = 2;
    const ended = Promise.withResolvers<undefined>();
    const later: Promise<unknown>[] = [];
    await db.transaction(() => {
      later.push(
        testTool.rejectionOf(
          db.outsideTransaction(async () => {
            await ended.promise;
            return db.transaction(() => Promise.resolve());
          }),
        ),
      );
      return Promise.resolve();
    });
    const gate = Promise.withResolvers<undefined>();
    const holder = db.transaction(() => gate.promise);
    ended.resolve(undefined);
    assert.ok((await later[0]) instanceof SqlTimeoutError);
    gate.resolve(undefined);
    await holder;
  });

  test('[sql-t509] a deadlock that took the savepoint with it is what the caller hears, and retries repeats', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    let runs = 0;
    const work = (): Promise<string> =>
      db.transaction(
        async () => {
          runs += 1;
          return db.savepoint(async (tx) => {
            if (runs === 1) {
              db.native.next = fakeLibraryError('deadlock', 'victim');
              try {
                return String((await tx.execute('UPDATE 1')).rows.length);
              } finally {
                // The server ended the transaction: there is no savepoint to go back to.
                db.native.next = fakeLibraryError('other', 'no transaction');
              }
            }
            return 'done';
          });
        },
        { retries: 1 },
      );
    assert.equal(await work(), 'done');
    assert.equal(runs, 2);
  });

  test('[sql-t74] an error of the own code of the work is thrown as it is, never mapped', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    const own = new TypeError('a bug of the work');
    const thrown = await testTool.rejectionOf(db.transaction(() => Promise.reject(own)));
    assert.equal(thrown, own);
    // Another library's error inside the work (an HTTP call refused) is not the database's.
    const other = fakeLibraryError('unavailable', 'ECONNREFUSED');
    const thrownOther = await testTool.rejectionOf(
      db.transaction(async (tx) => {
        await tx.execute('INSERT 1');
        throw other;
      }),
    );
    assert.equal(thrownOther, other);
    assert.ok(db.native.calls.map((c) => c.sql).includes('ROLLBACK'));
  });
});

describe('streams whose reader stops', () => {
  /** A connection whose streams give three rows, with the idle timeout of `streamIdleTimeoutMs`. */
  const open = async (streamIdleTimeoutMs?: number): Promise<FakeDatabase> => {
    const db = FakeDatabase.create()
      .configure(streamIdleTimeoutMs === undefined ? FILE : { ...FILE, streamIdleTimeoutMs })
      .attach();
    await db.connect();
    db.streamed = [{ id: 1 }, { id: 2 }, { id: 3 }];
    return db;
  };

  test('[sql-t75] a stream nobody reads gives its client back after the idle timeout; the next read throws', async () => {
    const db = await open(20);
    const rows = db.stream('SELECT id')[Symbol.asyncIterator]();
    testMatch.same((await rows.next()).value, { id: 1 });
    assert.equal(db.held, 1);
    // The reader stops without ending the loop (an aborted response).
    await testTool.settle(80);
    assert.equal(db.held, 0);
    const error = await testTool.rejectionOf(rows.next());
    assert.ok(error instanceof SqlTimeoutError);
    testMatch.like(error.params, {
      op: 'stream',
      streamIdleTimeoutMs: 20,
    });
  });

  test('[sql-t76] a reader that takes every row within the idle timeout is never cut short', async () => {
    const db = await open(60);
    const rows: unknown[] = [];
    for await (const row of db.stream('SELECT id')) {
      rows.push(row);
      // Longer than the timeout in all, shorter between two rows.
      await testTool.settle(30);
    }
    assert.equal(rows.length, 3);
    assert.equal(db.held, 0);
  });

  test('[sql-t77] 0 turns it off; breaking off still ends the stream at once', async () => {
    const db = await open(0);
    const rows = db.stream('SELECT id')[Symbol.asyncIterator]();
    await rows.next();
    await testTool.settle(40);
    assert.equal(db.held, 1);
    await rows.return?.(undefined);
    assert.equal(db.held, 0);
    for await (const row of db.stream('SELECT id')) {
      testMatch.same(row, { id: 1 });
      break;
    }
    assert.equal(db.held, 0);
  });

  test('[sql-t78] the default idle timeout is 60 s', async () => {
    vi.useFakeTimers();
    try {
      const db = await open();
      const rows = db.stream('SELECT id')[Symbol.asyncIterator]();
      await rows.next();
      await vi.advanceTimersByTimeAsync(SQL_TIMEOUT_DEFAULTS.streamIdleMs - 1);
      assert.equal(db.held, 1);
      await vi.advanceTimersByTimeAsync(1);
      assert.equal(db.held, 0);
      assert.equal(SQL_TIMEOUT_DEFAULTS.streamIdleMs, 60_000);
      await assert.rejects(rows.next(), SqlTimeoutError);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('connect in flight', () => {
  /** A connection whose `open` waits until `release` is called. */
  const gated = (): { db: FakeDatabase; release: () => void } => {
    const db = FakeDatabase.create().configure(FILE).attach();
    let release = (): void => undefined;
    db.openGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { db, release };
  };

  test('[sql-t79] a second connect while one runs waits for it and opens no second client', async () => {
    const { db, release } = gated();
    const first = db.connect();
    const second = db.connect();
    release();
    await Promise.all([first, second]);
    assert.equal(db.clients.length, 1);
    assert.equal(db.native, db.clients[0]);
  });

  test('[sql-t80] a close during a connect closes the client that connect opened', async () => {
    const { db, release } = gated();
    const connecting = db.connect();
    const closing = db.close();
    release();
    await connecting;
    await closing;
    assert.equal(db.clients.length, 1);
    assert.equal(db.clients[0]?.isClosed, true);
    assert.equal(db.isConnected, false);
  });

  test('[sql-t489] an open aborted without an error of its own is unavailable, no database error', async () => {
    const db = FakeDatabase.create('aborted').configure({ file: ':memory:' }).attach();
    const stop = new AbortController();
    vi.spyOn(
      db as unknown as { open(o: unknown, s: AbortSignal): Promise<never> },
      'open',
    ).mockImplementation(async (_options, signal) => {
      stop.abort();
      await Promise.resolve();
      signal.throwIfAborted();
      return assert.fail('not aborted');
    });
    await assert.rejects(db.connect(stop.signal), SqlUnavailableError);
  });

  test('[sql-t383] the signal of connect aborts the open: a client that opens anyway is closed, and the next connect opens anew', async () => {
    const { db, release } = gated();
    const controller = new AbortController();
    const connecting = db.connect(controller.signal);
    const reason = new Error('open timed out');
    controller.abort(reason);
    release();
    await assert.rejects(connecting);
    assert.equal(db.clients.length, 1);
    assert.equal(db.clients[0]?.isClosed, true);
    assert.equal(db.isConnected, false);
    await db.connect();
    assert.equal(db.clients.length, 2);
    assert.equal(db.isConnected, true);
  });
});
