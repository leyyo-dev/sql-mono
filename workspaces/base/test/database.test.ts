import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  config,
  ConfigLoadError,
  ConflictError,
  DeveloperError,
  Injectable,
  logger,
  UnprocessableContentError,
} from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  InjectSql,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlDatabaseError,
  SqlDeadlockError,
  SqlHost,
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

describe('[3.1] pool', () => {
  it('[3.1.1] finds an attached connection by its name, `main` without one', () => {
    const main = FakeDatabase.create().configure(FILE).attach();
    const reports = FakeDatabase.create('reports').configure(FILE).attach();
    expect(main.name).toBe('main');
    expect(sqls.get('main')).toBe(main);
    expect(sqls.get()).toBe(main);
    expect(sqls.get('reports')).toBe(reports);
    expect(sqls.find('other')).toBeUndefined();
    expect(sqls.list()).toEqual([main, reports]);
  });

  it('[3.1.2] get throws for a missing name', () => {
    expect(testTool.codeOf(() => sqls.get('other'))).toBe('leyyo.sql.not-found');
  });

  it('[3.1.3] gets a connection typed by its class, and checks the class', () => {
    const main = FakeDatabase.create('main').configure(FILE).attach();
    expect(sqls.get(FakeDatabase, 'main')).toBe(main);
    expect(testTool.codeOf(() => sqls.get(OtherDatabase, 'main'))).toBe('leyyo.sql.wrong-class');
  });

  it('[3.1.4] refuses a second connection of the same name', () => {
    FakeDatabase.create('main').configure(FILE).attach();
    expect(testTool.codeOf(() => FakeDatabase.create('main').configure(FILE).attach())).toBe(
      'leyyo.sql.duplicate-name',
    );
  });
});

describe('[3.2] setup', () => {
  it('[3.2.1] a setup is attached once', () => {
    const setup = FakeDatabase.create('a').configure(FILE);
    setup.attach();
    expect(testTool.codeOf(() => setup.attach())).toBe('leyyo.sql.attached');
  });

  it('[3.2.2] .configure() is called once and is required', () => {
    expect(testTool.codeOf(() => FakeDatabase.create('a').configure(FILE).configure(FILE))).toBe(
      'leyyo.sql.repeated-option',
    );
    expect(testTool.codeOf(() => FakeDatabase.create('b').attach())).toBe(
      'leyyo.sql.missing-options',
    );
  });

  it('[3.2.3] a name is kebab-case', () => {
    expect(testTool.codeOf(() => FakeDatabase.create('Main').configure(FILE).attach())).toBe(
      'leyyo.sql.invalid-name',
    );
  });
});

describe('[3.3] host', () => {
  it('[3.3.1] opens every connection at bootstrap and closes them at shutdown', async () => {
    const one = FakeDatabase.create('one').configure(FILE).attach();
    const two = FakeDatabase.create('two').configure(FILE).attach();
    const host = new SqlHost();
    await host.connect();
    expect([one.isConnected, two.isConnected]).toEqual([true, true]);
    const native = one.native;
    await host.close();
    expect([one.isConnected, two.isConnected]).toEqual([false, false]);
    expect(native.isClosed).toBe(true);
  });

  it('[3.3.2] a setup left without attach() and its options stops the bootstrap', async () => {
    FakeDatabase.create('lost');
    await expect(new SqlHost().connect()).rejects.toThrow(DeveloperError);
  });

  it('[3.3.3] a connection that cannot open stops the bootstrap with a mapped error', async () => {
    const db = FakeDatabase.create('broken').configure(FILE).attach();
    db.failOpen = fakeLibraryError('other', 'refused');
    const error = await testTool.rejectionOf(new SqlHost().connect());
    expect(error).toBeInstanceOf(SqlDatabaseError);
    expect((error as SqlDatabaseError).params).toMatchObject({ database: 'broken', op: 'connect' });
  });

  it('[3.3.4] a connection that fails to close is logged; the others still close', async () => {
    const one = FakeDatabase.create('one').configure(FILE).attach();
    const two = FakeDatabase.create('two').configure(FILE).attach();
    const host = new SqlHost();
    await host.connect();
    const broken = new SqlDatabaseError({ database: 'one', op: 'close' });
    vi.spyOn(one, 'close').mockRejectedValue(broken);
    const error = vi.fn();
    vi.spyOn(logger, 'named').mockReturnValue({ error } as unknown as ReturnType<
      typeof logger.named
    >);
    try {
      await host.close();
    } finally {
      vi.restoreAllMocks();
    }
    expect(two.isConnected).toBe(false);
    expect(error).toHaveBeenCalledWith('A SQL connection failed to close', broken, {
      database: 'one',
    });
  });
});

describe('[3.4] execute and errors', () => {
  it('[3.4.1] passes the statement and its parameters to the driver', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    db.native.next = { rows: [{ id: 1 }], affected: 0 };
    const result = await db.execute('SELECT id FROM t WHERE id = ?', [1]);
    expect(result).toEqual({ rows: [{ id: 1 }], affected: 0 });
    expect(db.native.calls).toEqual([{ sql: 'SELECT id FROM t WHERE id = ?', params: [1] }]);
  });

  it('[3.4.2] runs nothing before connect', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await expect(db.execute('SELECT 1')).rejects.toThrow(SqlUnavailableError);
    expect(testTool.codeOf(() => db.native)).toBe('leyyo.sql.not-open');
  });

  it('[3.4.3] maps the errors of the library, the original as the cause', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    const original = fakeLibraryError('duplicate', 'duplicate key', 'uq_name');
    db.native.next = original;
    const error = await testTool.rejectionOf(db.execute('INSERT'));
    expect(error).toBeInstanceOf(SqlDuplicateError);
    expect((error as SqlDuplicateError).params).toMatchObject({
      database: 'main',
      op: 'execute',
      constraint: 'uq_name',
    });
    expect((error as SqlDuplicateError).$causes).toContain(original);
  });

  it('[3.4.4] a raised error keeps the message of the database', () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    const error = db.mapError(fakeLibraryError('raised', 'stock is too low'), 'order');
    expect(error).toBeInstanceOf(SqlRaisedError);
    expect(error.message).toBe('stock is too low');
    expect(error.params).toMatchObject({ op: 'order' });
  });

  it('[3.4.5] an unknown error is SqlDatabaseError; an error of the platform stays', () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    expect(db.mapError(fakeLibraryError('other'))).toBeInstanceOf(SqlDatabaseError);
    const own = new SqlUnavailableError({ database: 'x', op: 'y' });
    expect(db.mapError(own)).toBe(own);
  });

  it('[3.4.6] a taken key is a conflict (409); a foreign key, check or not-null failure is 422', () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    const taken = db.mapError(fakeLibraryError('duplicate', 'duplicate key', 'uq_name'));
    const broken = db.mapError(fakeLibraryError('integrity', 'fk failed', 'fk_owner'));
    expect(taken).toBeInstanceOf(SqlDuplicateError);
    expect(taken).toBeInstanceOf(ConflictError);
    expect(broken).toBeInstanceOf(SqlIntegrityError);
    expect(broken).toBeInstanceOf(UnprocessableContentError);
    expect(broken).not.toBeInstanceOf(ConflictError);
    expect(broken.params).toMatchObject({ constraint: 'fk_owner' });
  });
});

describe('[3.5] injection', () => {
  it('[3.5.1] injects a connection by its name and by its class', () => {
    @Injectable()
    class ReportService {
      @InjectSql() accessor main!: SqlBase;
      @InjectSql('reports') accessor reports!: SqlBase;
      @InjectSql(FakeDatabase, 'reports') accessor typed!: FakeDatabase;
      @InjectSql(OtherDatabase, 'reports') accessor wrong!: OtherDatabase;
    }
    const service = new ReportService();
    const main = FakeDatabase.create().configure(FILE).attach();
    const reports = FakeDatabase.create('reports').configure(FILE).attach();
    expect(service.main).toBe(main);
    expect(service.reports).toBe(reports);
    expect(service.typed).toBe(reports);
    expect(testTool.codeOf(() => service.wrong)).toBe('leyyo.sql.wrong-class');
  });
});

describe('[3.6] configure', () => {
  it('[3.6.1] options go to the driver as they are; .native() once', async () => {
    const db = FakeDatabase.create().configure(FILE).native({ label: 'x' }).attach();
    await db.connect();
    expect(db.opened).toEqual(FILE);
    expect(db.library).toEqual({ label: 'x' });
    expect(testTool.codeOf(() => FakeDatabase.create('a').native({}).native({}))).toBe(
      'leyyo.sql.repeated-option',
    );
  });

  it('[3.6.2] a token, the class or an arrow is read at bootstrap, after the load', async () => {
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
          },
          'env',
        ),
      ],
    });
    await new SqlHost().connect();
    expect([byToken.opened?.file, byClass.opened?.file, byArrow.opened?.file]).toEqual([
      'main.db',
      'class.db',
      'arrow.db',
    ]);
  });

  it('[3.6.3] another config is refused at bootstrap; a driver without one refuses any', async () => {
    const db = FakeDatabase.create().configure(OtherConfig).attach();
    config.load({ sources: [testTool.source({ SQLT_OTHER_FILE: 'x.db' }, 'env')] });
    const error = await testTool.rejectionOf(db.connect());
    expect(error).toBeInstanceOf(DeveloperError);
    expect((error as DeveloperError).code).toBe('leyyo.sql.wrong-config');
    expect(testTool.codeOf(() => BareDatabase.create('bare').configure(FAKE_CONFIG).attach())).toBe(
      'leyyo.sql.no-config',
    );
  });

  it('[3.6.4] a missing value of a named connection stops the bootstrap', async () => {
    FakeDatabase.create('reports').configure(FAKE_CONFIG).attach();
    config.load({ sources: [testTool.source({ SQLT_FAKE_FILE: 'main.db' }, 'env')] });
    await expect(new SqlHost().connect()).rejects.toThrow(ConfigLoadError);
  });

  it('[3.6.5] create() and create("main") are the same name', () => {
    FakeDatabase.create().configure(FILE).attach();
    expect(testTool.codeOf(() => FakeDatabase.create('main').configure(FILE).attach())).toBe(
      'leyyo.sql.duplicate-name',
    );
  });
});

describe('[3.7] attach() is optional', () => {
  it('[3.7.1] configure(...) alone is attached when the host starts, in creation order', async () => {
    FakeDatabase.configure(FILE);
    FakeDatabase.named('reports').configure(FILE);
    expect(sqls.find()).toBeUndefined();
    await new SqlHost().connect();
    expect(sqls.list().map((d) => d.name)).toEqual(['main', 'reports']);
  });

  it('[3.7.2] attach() builds the connection on its line and returns it', () => {
    const reports = FakeDatabase.named('reports').configure(FILE).attach();
    expect(sqls.get('reports')).toBe(reports);
  });

  it('[3.7.3] a step after the connection is built is refused', async () => {
    const setup = FakeDatabase.configure(FILE);
    await new SqlHost().connect();
    expect(testTool.codeOf(() => setup.native(undefined as never))).toBe('leyyo.sql.attached');
  });
});

describe('[3.8] transactions, streams and batches', () => {
  it('[3.8.1] commits the work, or rolls it back and throws its error again', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    const done = await db.transaction(
      async (tx) => {
        await tx.execute('INSERT 1');
        return 'done';
      },
      { isolation: 'serializable', isReadOnly: false },
    );
    expect(done).toBe('done');
    expect(db.native.calls.map((c) => c.sql)).toEqual([
      'BEGIN {"isolation":"serializable","isReadOnly":false}',
      'INSERT 1',
      'COMMIT',
    ]);
    db.native.calls.length = 0;
    db.native.next = fakeLibraryError('duplicate', 'dup');
    await expect(db.transaction((tx) => tx.execute('INSERT 2'))).rejects.toThrow(SqlDuplicateError);
    expect(db.native.calls.map((c) => c.sql)).toEqual(['BEGIN {}', 'INSERT 2', 'ROLLBACK']);
  });

  it('[3.8.2] a statement after the work ended is a developer error', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    let kept: { execute(sql: string): Promise<unknown> } | undefined;
    await db.transaction((tx) => {
      kept = tx;
      return Promise.resolve();
    });
    const error = await testTool.rejectionOf(() => kept?.execute('SELECT 1'));
    expect((error as DeveloperError).code).toBe('leyyo.sql.transaction-ended');
  });

  it('[3.8.3] a conflict runs the whole work again, as many times as retries says', async () => {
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
    expect(await db.transaction(work, { retries: 2 })).toBe(3);
    runs = 0;
    await expect(db.transaction(work)).rejects.toThrow(SqlDeadlockError);
    expect(runs).toBe(1);
  });

  it('[3.8.4] a batch runs every set in one transaction; a stream gives the rows', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    expect(await db.batch('INSERT ?', [[1], [2], [3]])).toEqual({ affected: 0 });
    expect(db.native.calls.map((c) => c.sql)).toEqual([
      'BEGIN {}',
      'INSERT ?',
      'INSERT ?',
      'INSERT ?',
      'COMMIT',
    ]);
    expect(await db.batch('INSERT ?', [])).toEqual({ affected: 0 });
    db.native.next = { rows: [{ id: 1 }, { id: 2 }], affected: 0 };
    const rows: unknown[] = [];
    for await (const row of db.stream('SELECT id')) {
      rows.push(row);
    }
    expect(rows).toEqual([{ id: 1 }, { id: 2 }]);
  });

  it('[3.8.5] an error of the own code of the work is thrown as it is, never mapped', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    const own = new TypeError('a bug of the work');
    const thrown = await testTool.rejectionOf(db.transaction(() => Promise.reject(own)));
    expect(thrown).toBe(own);
    // Another library's error inside the work (an HTTP call refused) is not the database's.
    const other = fakeLibraryError('unavailable', 'ECONNREFUSED');
    const thrownOther = await testTool.rejectionOf(
      db.transaction(async (tx) => {
        await tx.execute('INSERT 1');
        throw other;
      }),
    );
    expect(thrownOther).toBe(other);
    expect(db.native.calls.map((c) => c.sql)).toContain('ROLLBACK');
  });
});

describe('[3.9] streams whose reader stops', () => {
  /** A connection whose streams give three rows, with the idle timeout of `streamIdleTimeoutMs`. */
  const open = async (streamIdleTimeoutMs?: number): Promise<FakeDatabase> => {
    const db = FakeDatabase.create()
      .configure(streamIdleTimeoutMs === undefined ? FILE : { ...FILE, streamIdleTimeoutMs })
      .attach();
    await db.connect();
    db.streamed = [{ id: 1 }, { id: 2 }, { id: 3 }];
    return db;
  };

  it('[3.9.1] a stream nobody reads gives its client back after the idle timeout; the next read throws', async () => {
    const db = await open(20);
    const rows = db.stream('SELECT id')[Symbol.asyncIterator]();
    expect((await rows.next()).value).toEqual({ id: 1 });
    expect(db.held).toBe(1);
    // The reader stops without ending the loop (an aborted response).
    await testTool.settle(80);
    expect(db.held).toBe(0);
    const error = await testTool.rejectionOf(rows.next());
    expect(error).toBeInstanceOf(SqlTimeoutError);
    expect((error as SqlTimeoutError).params).toMatchObject({
      op: 'stream',
      streamIdleTimeoutMs: 20,
    });
  });

  it('[3.9.2] a reader that takes every row within the idle timeout is never cut short', async () => {
    const db = await open(60);
    const rows: unknown[] = [];
    for await (const row of db.stream('SELECT id')) {
      rows.push(row);
      // Longer than the timeout in all, shorter between two rows.
      await testTool.settle(30);
    }
    expect(rows).toHaveLength(3);
    expect(db.held).toBe(0);
  });

  it('[3.9.3] 0 turns it off; breaking off still ends the stream at once', async () => {
    const db = await open(0);
    const rows = db.stream('SELECT id')[Symbol.asyncIterator]();
    await rows.next();
    await testTool.settle(40);
    expect(db.held).toBe(1);
    await rows.return?.(undefined);
    expect(db.held).toBe(0);
    for await (const row of db.stream('SELECT id')) {
      expect(row).toEqual({ id: 1 });
      break;
    }
    expect(db.held).toBe(0);
  });

  it('[3.9.4] the default idle timeout is 60 s', async () => {
    vi.useFakeTimers();
    try {
      const db = await open();
      const rows = db.stream('SELECT id')[Symbol.asyncIterator]();
      await rows.next();
      await vi.advanceTimersByTimeAsync(SQL_TIMEOUT_DEFAULTS.streamIdleMs - 1);
      expect(db.held).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(db.held).toBe(0);
      expect(SQL_TIMEOUT_DEFAULTS.streamIdleMs).toBe(60_000);
      await expect(rows.next()).rejects.toThrow(SqlTimeoutError);
    } finally {
      vi.useRealTimers();
    }
  });
});
