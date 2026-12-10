import { once } from 'node:events';
import type { Server, Socket } from 'node:net';
import { strict as assert } from 'node:assert';
import { afterEach, test, vi } from 'vitest';
import mysql from 'mysql2';
import { SqlHost, SqlUnavailableError, sqls } from '@leyyo/sql';
import { SqlMysql } from '@leyyo/sql-mysql';

afterEach(() => {
  sqls.$testReset();
});

test('[sql-t365] returning early from a MySQL stream destroys the underlying socket', async () => {
  const sockets = new Set<Socket>();
  const server = mysql.createServer((connection) => {
    const { stream } = connection as unknown as { stream: Socket };
    // Keep the server write side open after receiving FIN from the driver.
    stream.allowHalfOpen = true;
    sockets.add(stream);
    connection.on('error', () => undefined);
    connection.on('query', (query: string) => {
      if (query === 'SELECT 2 AS value') {
        const writer = connection as unknown as {
          writeColumns(columns: object[]): void;
          writeTextRow(row: string[]): void;
        };
        writer.writeColumns([
          {
            catalog: 'def',
            schema: '',
            table: '',
            orgTable: '',
            name: 'value',
            orgName: '',
            characterSet: 45,
            columnLength: 11,
            columnType: 3,
            flags: 0,
            decimals: 0,
          },
        ]);
        writer.writeTextRow(['2']);
      } else {
        connection.writeOk();
      }
    });
    connection.serverHandshake({
      protocolVersion: 10,
      serverVersion: '8.0.36',
      connectionId: 1,
      statusFlags: 2,
      characterSet: 45,
      capabilityFlags: 0xf7ff,
    });
  });
  const listener = (server as unknown as { _server: Server })._server;
  const listening = once(listener, 'listening');
  listener.listen(0, '127.0.0.1');
  await listening;
  const address = listener.address();
  assert.ok(address !== null && typeof address !== 'string');
  const db = SqlMysql.create('stalled-stream')
    .configure({ host: '127.0.0.1', port: address.port, user: 'user', database: 'app' })
    .attach();
  try {
    await db.connect();
    const checkout = await db.native.getConnection();
    const {
      connection: { stream },
    } = checkout as unknown as { connection: { stream: Socket } };
    checkout.release();
    const rows = db.stream<{ value: number }>('SELECT 2 AS value');
    let value: number | undefined;
    for await (const row of rows) {
      value = row.value;
      break;
    }
    assert.equal(value, 2);
    assert.equal(stream.destroyed, true);
    await db.execute('SELECT 3');
  } finally {
    for (const socket of sockets) {
      socket.destroy();
    }
    await db.close();
    await new Promise<void>((resolve) => {
      listener.close(() => {
        resolve();
      });
    });
  }
});

test('[sql-t359] shutdown destroys the MySQL checkout blocked on the opening probe', async () => {
  const request = Promise.withResolvers<Socket>();
  const sockets = new Set<Socket>();
  const server = mysql.createServer((connection) => {
    const { stream } = connection as unknown as { stream: Socket };
    sockets.add(stream);
    stream.once('close', () => {
      sockets.delete(stream);
    });
    connection.on('error', () => undefined);
    connection.on('query', (query: string) => {
      if (query === 'SELECT 1') {
        request.resolve(stream);
      } else {
        connection.writeOk();
      }
    });
    connection.serverHandshake({
      protocolVersion: 10,
      serverVersion: '8.0.36',
      connectionId: 1,
      statusFlags: 2,
      characterSet: 45,
      capabilityFlags: 0xf7ff,
    });
  });
  const listener = (server as unknown as { _server: Server })._server;
  const listening = once(listener, 'listening');
  listener.listen(0, '127.0.0.1');
  await listening;
  const address = listener.address();
  assert.ok(address !== null && typeof address !== 'string');
  const db = SqlMysql.create('stalled-probe')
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
      listener.close(() => {
        resolve();
      });
    });
    await connecting;
  }
});
