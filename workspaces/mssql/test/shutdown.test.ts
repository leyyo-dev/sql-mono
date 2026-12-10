import { EventEmitter, once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { strict as assert } from 'node:assert';
import { afterEach, test, vi } from 'vitest';
import { SqlHost, SqlUnavailableError, sqls } from '@leyyo/sql';
import { SqlMssql } from '@leyyo/sql-mssql';
import { mssql } from '@leyyo/sql-mssql/sdk';
import type { Request } from 'mssql';

afterEach(() => {
  vi.restoreAllMocks();
  sqls.$testReset();
});

test('[sql-t366] MSSQL shutdown cancels a stream that is waiting for its first row', async () => {
  const started = Promise.withResolvers<undefined>();
  const done = Promise.withResolvers<Record<string, never>>();
  const events = new EventEmitter();
  const order: string[] = [];
  const request = Object.assign(events, {
    query: () => {
      started.resolve(undefined);
      return done.promise;
    },
    cancel: () => {
      order.push('cancel');
    },
  });
  vi.spyOn(mssql.ConnectionPool.prototype, 'connect').mockResolvedValue(undefined);
  const poolApi: { close(): Promise<void> } = mssql.ConnectionPool.prototype;
  vi.spyOn(poolApi, 'close').mockImplementation(() => {
    order.push('close');
    return done.promise.then(() => undefined);
  });
  const db = SqlMssql.create('no-stream-reply')
    .configure({ host: '127.0.0.1', user: 'user', database: 'app', statementTimeoutMs: 0 })
    .attach();
  await db.connect();
  vi.spyOn(db.native, 'request').mockReturnValue(request as unknown as Request);
  const rows = db.stream('SELECT 1')[Symbol.asyncIterator]();
  const outcome = rows.next().catch((e: unknown) => e);
  let closing: Promise<void> | undefined;
  try {
    await started.promise;
    closing = db.close();
    assert.deepEqual(order, ['cancel', 'close']);
    events.emit('row', { value: 1 });
    let result: unknown;
    void outcome.then((value) => {
      result = value;
    });
    await vi.waitFor(
      () => {
        assert.ok(result instanceof SqlUnavailableError);
      },
      { timeout: 500 },
    );
    assert.deepEqual(order, ['cancel', 'close']);
  } finally {
    events.emit('done');
    done.resolve({});
    await outcome;
    await closing;
  }
});

test('[sql-t360] shutdown closes the MSSQL socket while the TDS handshake is pending', async () => {
  const request = Promise.withResolvers<Socket>();
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => {
      sockets.delete(socket);
    });
    socket.once('data', () => {
      request.resolve(socket);
    });
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  const beforeConnect = vi.fn();
  const db = SqlMssql.create('no-tds-reply')
    .configure({
      host: '127.0.0.1',
      port: address.port,
      user: 'user',
      database: 'app',
      connectTimeoutMs: 2000,
      ssl: false,
    })
    .native({ beforeConnect })
    .attach();
  const connecting = db.connect().catch((e: unknown) => e);
  try {
    const socket = await request.promise;
    await new SqlHost().close(80);
    await vi.waitFor(
      () => {
        assert.equal(socket.destroyed, true);
      },
      { timeout: 500 },
    );
    assert.ok((await connecting) instanceof SqlUnavailableError);
    assert.equal(beforeConnect.mock.calls.length, 1);
    assert.equal(db.isConnected, false);
  } finally {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    await connecting;
  }
});
