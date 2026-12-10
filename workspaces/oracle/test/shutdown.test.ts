import { strict as assert } from 'node:assert';
import { Readable } from 'node:stream';
import { afterEach, test, vi } from 'vitest';
import oracledb, { type Pool, type PoolAttributes } from 'oracledb';
import { Logger } from '@leyyo/core';
import { SqlDatabaseError, SqlHost, SqlUnavailableError, sqls } from '@leyyo/sql';
import { SqlOracle } from '@leyyo/sql-oracle';

afterEach(() => {
  vi.restoreAllMocks();
  sqls.$testReset();
});

const create = (): SqlOracle =>
  SqlOracle.create().configure({ host: 'localhost', database: 'xe', user: 'user' }).attach();

const poolApi: { createPool(options: PoolAttributes): Promise<Pool> } = oracledb;

test.each([
  ['successful', null, []],
  ['failed', new Error('cursor close failed'), [{ drop: true }]],
] as const)(
  '[sql-t367] Oracle waits for %s cursor cleanup before closing its checkout',
  async (_label, cleanupError, closeArgs) => {
    const destroying = Promise.withResolvers<undefined>();
    const cursorClosed = Promise.withResolvers<undefined>();
    const checkoutClosed = vi.fn(() => Promise.resolve());
    const stream = new Readable({
      objectMode: true,
      read() {
        this.push({ VALUE: 1 });
      },
      destroy(error, callback) {
        destroying.resolve(undefined);
        void cursorClosed.promise.then(() => {
          callback(cleanupError ?? error);
        });
      },
    });
    const getConnection = vi.fn(() =>
      Promise.resolve({ queryStream: () => stream, close: checkoutClosed }),
    );
    getConnection.mockResolvedValueOnce({
      queryStream: () => stream,
      close: vi.fn(() => Promise.resolve()),
    });
    const pool = { getConnection, close: () => Promise.resolve() };
    vi.spyOn(poolApi, 'createPool').mockResolvedValue(pool as unknown as Pool);
    const db = create();
    await db.connect();
    const rows = db.stream('SELECT 1 FROM DUAL')[Symbol.asyncIterator]();
    let returning: Promise<unknown> | undefined;
    try {
      assert.deepEqual(await rows.next(), { value: { VALUE: 1 }, done: false });
      returning = rows.return?.();
      await destroying.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(checkoutClosed.mock.calls.length, 0);
      cursorClosed.resolve(undefined);
      if (cleanupError === null) {
        assert.deepEqual(await returning, { value: undefined, done: true });
      } else {
        assert.ok(returning !== undefined);
        await assert.rejects(returning, SqlDatabaseError);
      }
      assert.deepEqual(checkoutClosed.mock.calls, [closeArgs]);
    } finally {
      cursorClosed.resolve(undefined);
      await returning?.catch(() => undefined);
      await db.close();
    }
  },
);

test('[sql-t361] Oracle shutdown force-closes the candidate pool while checkout is pending', async () => {
  const started = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<object>();
  const release = vi.fn(() => Promise.resolve());
  const close = vi.fn(() => Promise.resolve());
  const pool = {
    getConnection: () => {
      started.resolve(undefined);
      return gate.promise;
    },
    close,
  };
  vi.spyOn(poolApi, 'createPool').mockResolvedValue(pool as unknown as Pool);
  const db = create();
  const connecting = db.connect().catch((e: unknown) => e);
  try {
    await started.promise;
    await new SqlHost().close(80);
    assert.deepEqual(close.mock.calls, [[0]]);
    assert.ok((await connecting) instanceof SqlUnavailableError);
    gate.resolve({ close: release });
    await vi.waitFor(() => {
      assert.deepEqual(release.mock.calls, [[{ drop: true }]]);
    });
    assert.equal(db.isConnected, false);
  } finally {
    gate.resolve({ close: release });
  }
});

test('[sql-t362] an Oracle pool created after shutdown closes without attempting checkout', async () => {
  const started = Promise.withResolvers<undefined>();
  const gate = Promise.withResolvers<Pool>();
  const close = vi.fn(() => Promise.resolve());
  const getConnection = vi.fn(() => Promise.resolve({ close: () => Promise.resolve() }));
  const pool = { close, getConnection } as unknown as Pool;
  vi.spyOn(poolApi, 'createPool').mockImplementation(() => {
    started.resolve(undefined);
    return gate.promise;
  });
  const db = create();
  const connecting = db.connect().catch((e: unknown) => e);
  try {
    await started.promise;
    await new SqlHost().close(80);
    gate.resolve(pool);
    await vi.waitFor(() => {
      assert.deepEqual(close.mock.calls, [[0]]);
    });
    assert.ok((await connecting) instanceof SqlUnavailableError);
    assert.equal(getConnection.mock.calls.length, 0);
  } finally {
    gate.resolve(pool);
  }
});

test('[sql-t373] an Oracle stream whose result set never closes drops its checkout', async () => {
  const destroying = Promise.withResolvers<undefined>();
  const checkoutClosed = vi.fn<(options?: { drop?: boolean }) => Promise<void>>(() =>
    Promise.resolve(),
  );
  // The server never answers the close of the result set: destroy never calls back.
  const stream = new Readable({
    objectMode: true,
    read() {
      this.push({ VALUE: 1 });
    },
    destroy() {
      destroying.resolve(undefined);
    },
  });
  const getConnection = vi.fn(() =>
    Promise.resolve({ queryStream: () => stream, close: checkoutClosed }),
  );
  getConnection.mockResolvedValueOnce({
    queryStream: () => stream,
    close: vi.fn(() => Promise.resolve()),
  });
  const pool = { getConnection, close: () => Promise.resolve() };
  vi.spyOn(poolApi, 'createPool').mockResolvedValue(pool as unknown as Pool);
  const db = create();
  await db.connect();
  const rows = db.stream('SELECT 1 FROM DUAL')[Symbol.asyncIterator]();
  try {
    assert.deepEqual(await rows.next(), { value: { VALUE: 1 }, done: false });
    const returning = rows.return?.();
    await destroying.promise;
    assert.deepEqual(await returning, { value: undefined, done: true });
    assert.deepEqual(checkoutClosed.mock.calls, [[{ drop: true }]]);
  } finally {
    await db.close();
  }
});

test('[sql-t374] Oracle close waits for the pool being opened to close', async () => {
  const created = Promise.withResolvers<Pool>();
  const poolClosed = Promise.withResolvers<undefined>();
  const close = vi.fn(() => poolClosed.promise);
  const getConnection = vi.fn(() => Promise.resolve({ close: () => Promise.resolve() }));
  const pool = { close, getConnection } as unknown as Pool;
  const creating = Promise.withResolvers<undefined>();
  vi.spyOn(poolApi, 'createPool').mockImplementation(() => {
    creating.resolve(undefined);
    return created.promise;
  });
  const db = create();
  const connecting = db.connect().catch((e: unknown) => e);
  const state = { isClosed: false };
  let closing: Promise<void> | undefined;
  try {
    await creating.promise;
    closing = db.close().then(() => {
      state.isClosed = true;
    });
    created.resolve(pool);
    await vi.waitFor(() => {
      assert.deepEqual(close.mock.calls, [[0]]);
    });
    // The pool is closing but has not closed: close() still waits for it.
    assert.equal(state.isClosed, false);
    poolClosed.resolve(undefined);
    await closing;
    assert.ok((await connecting) instanceof SqlUnavailableError);
    assert.equal(getConnection.mock.calls.length, 0);
    assert.equal(db.isConnected, false);
  } finally {
    created.resolve(pool);
    poolClosed.resolve(undefined);
    await closing;
  }
});

test('[sql-t375] Oracle close gives up on a pool creation that never settles and says so', async () => {
  const warn = vi.fn();
  vi.spyOn(Logger.prototype as unknown as Record<'warn', unknown>, 'warn', 'get').mockReturnValue(
    warn,
  );
  const creating = Promise.withResolvers<undefined>();
  vi.spyOn(poolApi, 'createPool').mockImplementation(() => {
    creating.resolve(undefined);
    return new Promise<Pool>(() => undefined);
  });
  const db = SqlOracle.create()
    .configure({ host: 'localhost', database: 'xe', user: 'user', connectTimeoutMs: 50 })
    .attach();
  const connecting = db.connect().catch((e: unknown) => e);
  await creating.promise;
  await db.close();
  assert.ok((await connecting) instanceof SqlUnavailableError);
  assert.equal(db.isConnected, false);
  assert.ok(
    warn.mock.calls.some((c) => typeof c[0] === 'string' && c[0].includes('did not close in time')),
  );
});
