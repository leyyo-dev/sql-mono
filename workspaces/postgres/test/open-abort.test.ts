import { afterEach, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { SqlUnavailableError, sqls } from '@leyyo/sql';
import { SqlPostgres } from '@leyyo/sql-postgres';

afterEach(() => {
  sqls.$testReset();
});

describe('the open', () => {
  test('[sql-t485] an abort ends the open of a server that never answers at once', async () => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => {
      sockets.forEach((s) => s.destroy());
      server.close();
    });
    const db = SqlPostgres.create('silent')
      .configure({
        host: '127.0.0.1',
        port: (server.address() as AddressInfo).port,
        database: 'app',
        user: 'app',
        password: 'p',
      })
      .attach();
    const stop = new AbortController();
    const connecting = db.connect(stop.signal);
    setTimeout(() => {
      stop.abort();
    }, 100);
    const startedAt = Date.now();
    await assert.rejects(connecting, SqlUnavailableError);
    assert.ok(Date.now() - startedAt < 2000);
  });
});
