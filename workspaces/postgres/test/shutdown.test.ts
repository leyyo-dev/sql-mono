import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import { strict as assert } from 'node:assert';
import { afterEach, test, vi } from 'vitest';
import { SqlHost, SqlUnavailableError, sqls } from '@leyyo/sql';
import { SqlPostgres } from '@leyyo/sql-postgres';

afterEach(() => {
  sqls.$testReset();
});

test('[sql-t358] shutdown destroys the PostgreSQL checkout blocked on the opening probe', async () => {
  const request = Promise.withResolvers<Socket>();
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => {
      sockets.delete(socket);
    });
    socket.once('data', () => {
      socket.on('data', (data) => {
        if (data.includes('SELECT 1')) {
          request.resolve(socket);
        }
      });
      // AuthenticationOk and ReadyForQuery. Withhold the opening SELECT response.
      socket.write(Buffer.from('5200000008000000005a0000000549', 'hex'));
    });
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  const db = SqlPostgres.create('stalled-probe')
    .configure({
      host: '127.0.0.1',
      port: address.port,
      user: 'user',
      database: 'app',
      statementTimeoutMs: 0,
    })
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

/**
 * A fake PostgreSQL server for one cursor stream: it answers the opening probe, BEGIN, DECLARE and
 * one FETCH with one row; ROLLBACK only when `isRollbackAnswered`, a stalled peer otherwise.
 */
const cursorServer = async (
  isRollbackAnswered: boolean,
): Promise<{
  port: number;
  sockets: Set<Socket>;
  connections: { count: number };
  fetched: Promise<Socket>;
  rolledBack: Promise<void>;
  close: () => Promise<void>;
}> => {
  const sockets = new Set<Socket>();
  const connections = { count: 0 };
  const fetched = Promise.withResolvers<Socket>();
  const rolledBack = Promise.withResolvers<undefined>();
  const server = createServer((socket) => {
    connections.count++;
    sockets.add(socket);
    socket.once('close', () => {
      sockets.delete(socket);
    });
    socket.once('data', () => {
      socket.write(Buffer.from('5200000008000000005a0000000549', 'hex'));
      socket.on('data', (data) => {
        const command = data.toString('utf8', 5, data.length - 1);
        let tag: string;
        let status = '5a0000000554';
        if (command === 'SELECT 1') {
          tag = 'SELECT 0';
          status = '5a0000000549';
        } else if (command === 'BEGIN') {
          tag = 'BEGIN';
        } else if (command.startsWith('DECLARE ')) {
          tag = 'DECLARE CURSOR';
        } else if (command.startsWith('FETCH ')) {
          // RowDescription and DataRow with zero fields, followed by FETCH completion.
          socket.write(Buffer.from('5400000006000044000000060000', 'hex'));
          fetched.resolve(socket);
          tag = 'FETCH 1';
        } else if (command === 'ROLLBACK' && isRollbackAnswered) {
          rolledBack.resolve(undefined);
          tag = 'ROLLBACK';
          status = '5a0000000549';
        } else {
          return;
        }
        const completion = Buffer.alloc(tag.length + 6);
        completion.write('C');
        completion.writeUInt32BE(tag.length + 5, 1);
        completion.write(tag, 5);
        socket.write(Buffer.concat([completion, Buffer.from(status, 'hex')]));
      });
    });
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  assert.ok(address !== null && typeof address !== 'string');
  return {
    port: address.port,
    sockets,
    connections,
    fetched: fetched.promise,
    rolledBack: rolledBack.promise,
    close: async () => {
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
};

test('[sql-t364] returning early from a PostgreSQL stream closes its checkout without a reply', async () => {
  const server = await cursorServer(false);
  const db = SqlPostgres.create('stalled-cursor-close')
    .configure({ host: '127.0.0.1', port: server.port, user: 'user', database: 'app' })
    .attach();
  const rows = db.stream('SELECT 2')[Symbol.asyncIterator]();
  let returning: Promise<unknown> | undefined;
  try {
    await db.connect();
    assert.equal((await rows.next()).done, false);
    const socket = await server.fetched;
    returning = rows.return?.();
    // The ROLLBACK gets no answer: the client is discarded after the stream's end deadline.
    await vi.waitFor(
      () => {
        assert.equal(socket.destroyed, true);
      },
      { timeout: 5_000 },
    );
    assert.deepEqual(await returning, { value: undefined, done: true });
  } finally {
    await server.close();
    await returning?.catch(() => undefined);
    await db.close();
  }
});

test('[sql-t372] returning early from a PostgreSQL stream rolls back and reuses its client', async () => {
  const server = await cursorServer(true);
  const db = SqlPostgres.create('answered-cursor-close')
    .configure({ host: '127.0.0.1', port: server.port, user: 'user', database: 'app' })
    .attach();
  const rows = db.stream('SELECT 2')[Symbol.asyncIterator]();
  try {
    await db.connect();
    assert.equal((await rows.next()).done, false);
    const socket = await server.fetched;
    assert.deepEqual(await rows.return?.(), { value: undefined, done: true });
    await server.rolledBack;
    assert.equal(socket.destroyed, false);
    // The next statement runs on the same client: no new connection is opened.
    await db.execute('SELECT 1');
    assert.equal(server.connections.count, 1);
    assert.equal(socket.destroyed, false);
  } finally {
    await rows.return?.().catch(() => undefined);
    await db.close();
    await server.close();
  }
});
