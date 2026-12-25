import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, sourceHooks } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { sqls, type SourceClosed, type SourceOpened } from '@leyyo/sql';
import { BareDatabase, FAKE_CONFIG, FakeDatabase } from './fake.ts';

const FILE = { file: ':memory:' };

afterEach(() => {
  sqls.$testReset();
  sourceHooks.$testReset();
  config.$testReset();
});

describe('hooks', () => {
  test('[sql-t91] a hook object and a transport get opened and closed', async () => {
    const opened: SourceOpened[] = [];
    const closed: SourceClosed[] = [];
    const sent: { channel: string; data: object }[] = [];
    sqls.hook({ opened: (e) => void opened.push(e), closed: (e) => void closed.push(e) });
    sqls.hook(testTool.transport(sent));
    const db = FakeDatabase.create('reports').configure(FILE).attach();
    await db.connect();
    await db.connect();
    await testTool.settle();
    assert.equal(opened.length, 1);
    testMatch.like(opened[0], {
      area: 'sql',
      tech: 'fake',
      name: 'reports',
      driver: 'FakeDatabase',
      given: 'options',
      fields: { file: ':memory:' },
      omitted: [],
      hasNative: false,
    });
    assert.equal(opened[0]?.sharedWith, undefined);
    assert.ok(!Number.isNaN(Date.parse(opened[0]?.openedAt ?? '')));
    await db.close();
    await db.close();
    await testTool.settle();
    assert.equal(closed.length, 1);
    testMatch.like(closed[0], { area: 'sql', tech: 'fake', name: 'reports' });
    assert.ok((closed[0]?.openMs ?? NaN) >= 0);
    testMatch.same(
      sent.map((i) => i.channel),
      ['sql.opened', 'sql.closed'],
    );
    testMatch.same(sent[0]?.data, opened[0]);
  });

  test('[sql-t490] a connection opened while the old one still closes has its own opened and closed', async () => {
    let opened = 0;
    let closed = 0;
    sqls.hook({ opened: () => void (opened += 1), closed: () => void (closed += 1) });
    const db = FakeDatabase.create('reports').configure(FILE).attach();
    await db.connect();
    const gate = Promise.withResolvers<undefined>();
    db.shutGate = gate.promise;
    const closing = db.close();
    await db.connect();
    gate.resolve(undefined);
    await closing;
    assert.equal(db.isConnected, true);
    await db.close();
    await testTool.settle();
    testMatch.same([opened, closed], [2, 2]);
  });

  test('[sql-t92] a config names its section; a driver without a config emits too', async () => {
    config.load({ sources: [testTool.source({ SQLT_FAKE_FILE: 'a.db' }, 'env')] });
    const opened: SourceOpened[] = [];
    sqls.hook({ opened: (e) => void opened.push(e) });
    const db = FakeDatabase.create().configure(FAKE_CONFIG).attach();
    const bare = BareDatabase.create('bare').configure(FILE).attach();
    await db.connect();
    await bare.connect();
    await testTool.settle();
    testMatch.like(opened[0], {
      given: 'config',
      config: { fqn: FAKE_CONFIG, prefix: 'SQLT_FAKE' },
      fields: { file: 'a.db' },
    });
    testMatch.like(opened[1], { name: 'bare', driver: 'BareDatabase', given: 'options' });
  });

  test('[sql-t93] without a hook nothing is built', async () => {
    const db = FakeDatabase.create().configure(FILE).attach();
    let read = 0;
    // Only building an event reads the driver's class.
    Object.defineProperty(db, 'constructor', {
      get: () => {
        read += 1;
        return FakeDatabase;
      },
    });
    await db.connect();
    await db.close();
    await testTool.settle();
    assert.equal(read, 0);
  });

  test('[sql-t94] a failing hook fails neither connect nor close', async () => {
    const opened: SourceOpened[] = [];
    sqls.hook({
      opened: () => Promise.reject(new Error('down')),
      closed: () => {
        throw new Error('sync');
      },
    });
    sqls.hook({ opened: (e) => void opened.push(e) });
    const db = FakeDatabase.create().configure(FILE).attach();
    await assert.doesNotReject(db.connect());
    await assert.doesNotReject(db.close());
    await testTool.settle();
    assert.equal(opened.length, 1);
  });

  test('[sql-t344] a hook that never settles delays neither connect nor close; statements send nothing', async () => {
    const calls: string[] = [];
    const never = new Promise<void>(() => undefined);
    sqls.hook({
      opened: () => {
        calls.push('opened');
        return never;
      },
      closed: () => {
        calls.push('closed');
        return never;
      },
    });
    const db = FakeDatabase.create().configure(FILE).attach();
    await db.connect();
    await db.execute('SELECT 1');
    await db.transaction((tx) => tx.execute('SELECT 2'));
    await db.close();
    await testTool.settle();
    testMatch.same(calls, ['opened', 'closed']);
  });

  test('[sql-t95] a connection that fails to open sends nothing', async () => {
    const opened: SourceOpened[] = [];
    sqls.hook({ opened: (e) => void opened.push(e) });
    const db = FakeDatabase.create().configure(FILE).attach();
    db.failOpen = new Error('refused');
    await assert.rejects(db.connect());
    await testTool.settle();
    assert.equal(opened.length, 0);
  });

  test('[sql-t96] a connection with hooks of its own sends only to them', async () => {
    const area: string[] = [];
    const own: string[] = [];
    const sent: { channel: string; data: object }[] = [];
    sqls.hook({ opened: (e) => void area.push(e.name), closed: (e) => void area.push(e.name) });
    const db = FakeDatabase.create('reports')
      .configure(FILE)
      .hook({ opened: (e) => void own.push(`opened ${e.name}`) })
      .hook(testTool.transport(sent))
      .attach();
    await db.connect();
    await db.close();
    await testTool.settle();
    testMatch.same(own, ['opened reports']);
    testMatch.same(
      sent.map((i) => i.channel),
      ['sql.opened', 'sql.closed'],
    );
    testMatch.same(area, []);
  });

  test('[sql-t97] a connection without hooks of its own still sends to the area', async () => {
    const area: string[] = [];
    const own: string[] = [];
    sqls.hook({ opened: (e) => void area.push(e.name) });
    const db = FakeDatabase.create('reports')
      .configure(FILE)
      .hook({ opened: (e) => void own.push(e.name) })
      .attach();
    const other = FakeDatabase.create('other').configure(FILE).attach();
    await db.connect();
    await other.connect();
    await testTool.settle();
    testMatch.same(own, ['reports']);
    testMatch.same(area, ['other']);
  });

  test('[sql-t98] an area hook with override replaces the hooks of a connection', async () => {
    const area: string[] = [];
    const plain: string[] = [];
    const own: string[] = [];
    sqls.hook({ opened: (e) => void area.push(e.name) }, { override: true });
    sqls.hook({ opened: (e) => void plain.push(e.name) });
    const db = FakeDatabase.create('reports')
      .configure(FILE)
      .hook({ opened: (e) => void own.push(e.name) })
      .attach();
    const other = FakeDatabase.create('other').configure(FILE).attach();
    await db.connect();
    await other.connect();
    await testTool.settle();
    testMatch.same(area, ['reports', 'other']);
    testMatch.same(plain, ['other']);
    testMatch.same(own, []);
  });

  test('[sql-t99] a hook of every data source reaches a SQL connection', async () => {
    const opened: SourceOpened[] = [];
    const closed: SourceClosed[] = [];
    const sent: { channel: string; data: object }[] = [];
    sourceHooks.hook({ opened: (e) => void opened.push(e), closed: (e) => void closed.push(e) });
    sourceHooks.hook(testTool.transport(sent));
    const db = FakeDatabase.create('reports').configure(FILE).attach();
    await db.connect();
    await db.close();
    await testTool.settle();
    testMatch.same(
      opened.map((e) => [e.area, e.name]),
      [['sql', 'reports']],
    );
    testMatch.same(
      closed.map((e) => [e.area, e.name]),
      [['sql', 'reports']],
    );
    testMatch.same(
      sent.map((i) => i.channel),
      ['sql.opened', 'sql.closed'],
    );
  });

  test('[sql-t100] .hook(...) adds on every call and is refused once attached', async () => {
    const first: string[] = [];
    const second: string[] = [];
    const setup = FakeDatabase.create('reports')
      .configure(FILE)
      .hook({ opened: (e) => void first.push(e.name) })
      .hook({ opened: (e) => void second.push(e.name) });
    const db = setup.attach();
    assert.throws(() => setup.hook({}), testMatch.error({ code: 'leyyo.core.setup.attached' }));
    await db.connect();
    await testTool.settle();
    testMatch.same(first, ['reports']);
    testMatch.same(second, ['reports']);
  });
});
