import { afterEach, describe, expect, it } from 'vitest';
import { config, sourceHooks } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { sqls, type SourceClosed, type SourceOpened } from '@leyyo/sql';
import { BareDatabase, FAKE_CONFIG, FakeDatabase } from './fake.ts';

const FILE = { file: ':memory:' };

afterEach(() => {
  sqls.$testReset();
  sourceHooks.$testReset();
  config.$testReset();
});

describe('[7.1] hooks', () => {
  it('[7.1.1] a hook object and a transport get opened and closed', async () => {
    const opened: SourceOpened[] = [];
    const closed: SourceClosed[] = [];
    const sent: { channel: string; data: object }[] = [];
    sqls.hook({ opened: (e) => void opened.push(e), closed: (e) => void closed.push(e) });
    sqls.hook(testTool.transport(sent));
    const db = FakeDatabase.create('reports').configure(FILE).attach();
    await db.connect();
    await db.connect();
    await testTool.settle();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      area: 'sql',
      tech: 'fake',
      name: 'reports',
      driver: 'FakeDatabase',
      given: 'options',
      fields: { file: ':memory:' },
      omitted: [],
      hasNative: false,
    });
    expect(opened[0]?.sharedWith).toBeUndefined();
    expect(Date.parse(opened[0]?.openedAt ?? '')).not.toBeNaN();
    await db.close();
    await db.close();
    await testTool.settle();
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ area: 'sql', tech: 'fake', name: 'reports' });
    expect(closed[0]?.openMs).toBeGreaterThanOrEqual(0);
    expect(sent.map((i) => i.channel)).toEqual(['sql.opened', 'sql.closed']);
    expect(sent[0]?.data).toEqual(opened[0]);
  });

  it('[7.1.2] a config names its section; a driver without a config emits too', async () => {
    config.load({ sources: [testTool.source({ SQLT_FAKE_FILE: 'a.db' }, 'env')] });
    const opened: SourceOpened[] = [];
    sqls.hook({ opened: (e) => void opened.push(e) });
    const db = FakeDatabase.create().configure(FAKE_CONFIG).attach();
    const bare = BareDatabase.create('bare').configure(FILE).attach();
    await db.connect();
    await bare.connect();
    await testTool.settle();
    expect(opened[0]).toMatchObject({
      given: 'config',
      config: { fqn: FAKE_CONFIG, prefix: 'SQLT_FAKE' },
      fields: { file: 'a.db' },
    });
    expect(opened[1]).toMatchObject({ name: 'bare', driver: 'BareDatabase', given: 'options' });
  });

  it('[7.1.3] without a hook nothing is built', async () => {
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
    expect(read).toBe(0);
  });

  it('[7.1.4] a failing hook fails neither connect nor close', async () => {
    const opened: SourceOpened[] = [];
    sqls.hook({
      opened: () => Promise.reject(new Error('down')),
      closed: () => {
        throw new Error('sync');
      },
    });
    sqls.hook({ opened: (e) => void opened.push(e) });
    const db = FakeDatabase.create().configure(FILE).attach();
    await expect(db.connect()).resolves.toBeUndefined();
    await expect(db.close()).resolves.toBeUndefined();
    await testTool.settle();
    expect(opened).toHaveLength(1);
  });

  it('[7.1.5] a connection that fails to open sends nothing', async () => {
    const opened: SourceOpened[] = [];
    sqls.hook({ opened: (e) => void opened.push(e) });
    const db = FakeDatabase.create().configure(FILE).attach();
    db.failOpen = new Error('refused');
    await expect(db.connect()).rejects.toThrow();
    await testTool.settle();
    expect(opened).toHaveLength(0);
  });

  it('[7.1.6] a connection with hooks of its own sends only to them', async () => {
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
    expect(own).toEqual(['opened reports']);
    expect(sent.map((i) => i.channel)).toEqual(['sql.opened', 'sql.closed']);
    expect(area).toEqual([]);
  });

  it('[7.1.7] a connection without hooks of its own still sends to the area', async () => {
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
    expect(own).toEqual(['reports']);
    expect(area).toEqual(['other']);
  });

  it('[7.1.8] an area hook with override replaces the hooks of a connection', async () => {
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
    expect(area).toEqual(['reports', 'other']);
    expect(plain).toEqual(['other']);
    expect(own).toEqual([]);
  });

  it('[7.1.9] a hook of every data source reaches a SQL connection', async () => {
    const opened: SourceOpened[] = [];
    const closed: SourceClosed[] = [];
    const sent: { channel: string; data: object }[] = [];
    sourceHooks.hook({ opened: (e) => void opened.push(e), closed: (e) => void closed.push(e) });
    sourceHooks.hook(testTool.transport(sent));
    const db = FakeDatabase.create('reports').configure(FILE).attach();
    await db.connect();
    await db.close();
    await testTool.settle();
    expect(opened.map((e) => [e.area, e.name])).toEqual([['sql', 'reports']]);
    expect(closed.map((e) => [e.area, e.name])).toEqual([['sql', 'reports']]);
    expect(sent.map((i) => i.channel)).toEqual(['sql.opened', 'sql.closed']);
  });

  it('[7.1.10] .hook(...) adds on every call and is refused once attached', async () => {
    const first: string[] = [];
    const second: string[] = [];
    const setup = FakeDatabase.create('reports')
      .configure(FILE)
      .hook({ opened: (e) => void first.push(e.name) })
      .hook({ opened: (e) => void second.push(e.name) });
    const db = setup.attach();
    expect(() => setup.hook({})).toThrow(expect.objectContaining({ code: 'leyyo.sql.attached' }));
    await db.connect();
    await testTool.settle();
    expect(first).toEqual(['reports']);
    expect(second).toEqual(['reports']);
  });
});
