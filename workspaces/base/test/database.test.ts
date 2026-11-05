import { afterEach, describe, expect, it } from 'vitest';
import { DeveloperError, Injectable } from '@leyyo/core';
import {
  InjectSql,
  SqlConstraintError,
  SqlDatabaseError,
  SqlHost,
  SqlRaisedError,
  SqlUnavailableError,
  sqls,
  type SqlDatabase,
} from '@leyyo/sql';
import { FakeDatabase, FakeLibraryError, OtherDatabase } from './fake.ts';

/** The key of a developer error, or `undefined` for anything else. */
function codeOf(call: () => unknown): string | undefined {
  try {
    call();
  } catch (e) {
    return e instanceof DeveloperError ? e.code : undefined;
  }
  return undefined;
}

const FILE = { file: ':memory:' };

afterEach(() => {
  sqls.$testReset();
});

describe('[3.1] pool', () => {
  it('[3.1.1] finds an attached connection by its name, `default` without one', () => {
    const main = FakeDatabase.create('main').sql(FILE).attach();
    const unnamed = FakeDatabase.create().sql(FILE).attach();
    expect(sqls.get('main')).toBe(main);
    expect(sqls.get()).toBe(unnamed);
    expect(sqls.find('other')).toBeUndefined();
    expect(sqls.list()).toEqual([main, unnamed]);
  });

  it('[3.1.2] get throws for a missing name', () => {
    expect(codeOf(() => sqls.get('other'))).toBe('leyyo.sql.not-found');
  });

  it('[3.1.3] gets a connection typed by its class, and checks the class', () => {
    const main = FakeDatabase.create('main').sql(FILE).attach();
    expect(sqls.get(FakeDatabase, 'main')).toBe(main);
    expect(codeOf(() => sqls.get(OtherDatabase, 'main'))).toBe('leyyo.sql.wrong-class');
  });

  it('[3.1.4] refuses a second connection of the same name', () => {
    FakeDatabase.create('main').sql(FILE).attach();
    expect(codeOf(() => FakeDatabase.create('main').sql(FILE).attach())).toBe(
      'leyyo.sql.duplicate-name',
    );
  });
});

describe('[3.2] setup', () => {
  it('[3.2.1] a setup is attached once', () => {
    const setup = FakeDatabase.create('a').sql(FILE);
    setup.attach();
    expect(codeOf(() => setup.attach())).toBe('leyyo.sql.attached');
  });

  it('[3.2.2] .sql() is called once and is required', () => {
    expect(codeOf(() => FakeDatabase.create('a').sql(FILE).sql(FILE))).toBe(
      'leyyo.sql.repeated-option',
    );
    expect(codeOf(() => FakeDatabase.create('b').attach())).toBe('leyyo.sql.missing-options');
  });

  it('[3.2.3] a name is kebab-case', () => {
    expect(codeOf(() => FakeDatabase.create('Main').sql(FILE).attach())).toBe(
      'leyyo.sql.invalid-name',
    );
  });
});

describe('[3.3] host', () => {
  it('[3.3.1] opens every connection at bootstrap and closes them at shutdown', async () => {
    const one = FakeDatabase.create('one').sql(FILE).attach();
    const two = FakeDatabase.create('two').sql(FILE).attach();
    const host = new SqlHost();
    await host.connect();
    expect([one.isConnected, two.isConnected]).toEqual([true, true]);
    const native = one.native;
    await host.close();
    expect([one.isConnected, two.isConnected]).toEqual([false, false]);
    expect(native.isClosed).toBe(true);
  });

  it('[3.3.2] a setup never attached stops the bootstrap', async () => {
    FakeDatabase.create('lost');
    await expect(new SqlHost().connect()).rejects.toThrow(DeveloperError);
  });

  it('[3.3.3] a connection that cannot open stops the bootstrap with a mapped error', async () => {
    const db = FakeDatabase.create('broken').sql(FILE).attach();
    db.failOpen = new FakeLibraryError('other', 'refused');
    const error = await new SqlHost().connect().then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(SqlDatabaseError);
    expect((error as SqlDatabaseError).params).toMatchObject({ database: 'broken', op: 'connect' });
  });
});

describe('[3.4] execute and errors', () => {
  it('[3.4.1] passes the statement and its parameters to the driver', async () => {
    const db = FakeDatabase.create().sql(FILE).attach();
    await db.connect();
    db.native.next = { rows: [{ id: 1 }], affected: 0 };
    const result = await db.execute('SELECT id FROM t WHERE id = ?', [1]);
    expect(result).toEqual({ rows: [{ id: 1 }], affected: 0 });
    expect(db.native.calls).toEqual([{ sql: 'SELECT id FROM t WHERE id = ?', params: [1] }]);
  });

  it('[3.4.2] runs nothing before connect', async () => {
    const db = FakeDatabase.create().sql(FILE).attach();
    await expect(db.execute('SELECT 1')).rejects.toThrow(SqlUnavailableError);
    expect(codeOf(() => db.native)).toBe('leyyo.sql.not-connected');
  });

  it('[3.4.3] maps the errors of the library, the original as the cause', async () => {
    const db = FakeDatabase.create().sql(FILE).attach();
    await db.connect();
    const original = new FakeLibraryError('constraint', 'duplicate key', 'uq_name');
    db.native.next = original;
    const error = await db.execute('INSERT').then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(SqlConstraintError);
    expect((error as SqlConstraintError).params).toMatchObject({
      database: 'default',
      op: 'execute',
      constraint: 'uq_name',
    });
    expect((error as SqlConstraintError).$causes).toContain(original);
  });

  it('[3.4.4] a raised error keeps the message of the database', () => {
    const db = FakeDatabase.create().sql(FILE).attach();
    const error = db.mapError(new FakeLibraryError('raised', 'stock is too low'), 'order');
    expect(error).toBeInstanceOf(SqlRaisedError);
    expect(error.message).toBe('stock is too low');
    expect(error.params).toMatchObject({ op: 'order' });
  });

  it('[3.4.5] an unknown error is SqlDatabaseError; an error of the platform stays', () => {
    const db = FakeDatabase.create().sql(FILE).attach();
    expect(db.mapError(new FakeLibraryError('other'))).toBeInstanceOf(SqlDatabaseError);
    const own = new SqlUnavailableError({ database: 'x', op: 'y' });
    expect(db.mapError(own)).toBe(own);
  });
});

describe('[3.5] injection', () => {
  it('[3.5.1] injects a connection by its name and by its class', () => {
    @Injectable()
    class ReportService {
      @InjectSql() accessor main!: SqlDatabase;
      @InjectSql('reports') accessor reports!: SqlDatabase;
      @InjectSql(FakeDatabase, 'reports') accessor typed!: FakeDatabase;
      @InjectSql(OtherDatabase, 'reports') accessor wrong!: OtherDatabase;
    }
    const service = new ReportService();
    const main = FakeDatabase.create().sql(FILE).attach();
    const reports = FakeDatabase.create('reports').sql(FILE).attach();
    expect(service.main).toBe(main);
    expect(service.reports).toBe(reports);
    expect(service.typed).toBe(reports);
    expect(codeOf(() => service.wrong)).toBe('leyyo.sql.wrong-class');
  });
});
