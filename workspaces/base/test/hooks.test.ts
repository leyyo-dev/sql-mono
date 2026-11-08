import { afterEach, describe, expect, it } from 'vitest';
import { config, type HookTransport, type ConfigSource } from '@leyyo/core';
import { sqls, type SourceClosed, type SourceOpened } from '@leyyo/sql';
import { BareDatabase, FAKE_CONFIG, FakeDatabase } from './fake.ts';

/** Waits until the hooks' calls, which are not awaited, ran. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A config source of fixed values. */
const env = (values: Record<string, string>): ConfigSource => ({
  name: 'env',
  keys: () => Object.keys(values),
  get: (key) => values[key],
});

/** A transport that keeps what it is sent. */
function fakeTransport(sent: { channel: string; data: object }[]): HookTransport {
  return {
    send: (channel, data) => {
      sent.push({ channel, data });
      return Promise.resolve();
    },
    request: () => Promise.reject(new Error('no request')),
    consume: () => Promise.resolve(() => Promise.resolve()),
  };
}

const FILE = { file: ':memory:' };

afterEach(() => {
  sqls.$testReset();
  config.$testReset();
});

describe('[7.1] hooks', () => {
  it('[7.1.1] a hook object and a transport get opened and closed', async () => {
    const opened: SourceOpened[] = [];
    const closed: SourceClosed[] = [];
    const sent: { channel: string; data: object }[] = [];
    sqls.hook({ opened: (e) => void opened.push(e), closed: (e) => void closed.push(e) });
    sqls.hook(fakeTransport(sent));
    const db = FakeDatabase.create('reports').configure(FILE).attach();
    await db.connect();
    await db.connect();
    await settle();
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
    await settle();
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ area: 'sql', tech: 'fake', name: 'reports' });
    expect(closed[0]?.openMs).toBeGreaterThanOrEqual(0);
    expect(sent.map((i) => i.channel)).toEqual(['sql.opened', 'sql.closed']);
    expect(sent[0]?.data).toEqual(opened[0]);
  });

  it('[7.1.2] a config names its section; a driver without a config emits too', async () => {
    config.load({ sources: [env({ SQLT_FAKE_FILE: 'a.db' })] });
    const opened: SourceOpened[] = [];
    sqls.hook({ opened: (e) => void opened.push(e) });
    const db = FakeDatabase.create().configure(FAKE_CONFIG).attach();
    const bare = BareDatabase.create('bare').configure(FILE).attach();
    await db.connect();
    await bare.connect();
    await settle();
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
    Object.defineProperty(db, 'tech', {
      get: () => {
        read += 1;
        return 'fake';
      },
    });
    await db.connect();
    await db.close();
    await settle();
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
    await settle();
    expect(opened).toHaveLength(1);
  });

  it('[7.1.5] a connection that fails to open sends nothing', async () => {
    const opened: SourceOpened[] = [];
    sqls.hook({ opened: (e) => void opened.push(e) });
    const db = FakeDatabase.create().configure(FILE).attach();
    db.failOpen = new Error('refused');
    await expect(db.connect()).rejects.toThrow();
    await settle();
    expect(opened).toHaveLength(0);
  });
});
