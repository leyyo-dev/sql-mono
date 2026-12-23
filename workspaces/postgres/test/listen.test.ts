import { EventEmitter } from 'node:events';
import { strict as assert } from 'node:assert';
import { afterEach, describe, test } from 'vitest';
import { config, DeveloperError, envSource } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { SqlUnavailableError, sqls } from '@leyyo/sql';
import { SqlPostgres, SqlPostgresConfig } from '@leyyo/sql-postgres';
import { vitestKit } from '@leyyo/test/vitest';

// The server tests run when SQL_POSTGRES_HOST is set, as in postgres.test.ts.
const isSet =
  testTool.envOf('SQL_POSTGRES')['host'] !== undefined ||
  testTool.envOf('PG')['host'] !== undefined;

/** A client of pg as far as `listen` uses it: statements, events and its release. */
class FakeClient extends EventEmitter {
  readonly statements: string[] = [];
  released: Error | boolean | undefined | 'no' = 'no';
  readonly connection = { stream: { destroy: (): void => undefined } };

  query(sql: string): Promise<{ rows: unknown[] }> {
    this.statements.push(sql);
    return Promise.resolve({ rows: [] });
  }

  release(e?: Error | boolean): void {
    this.released = e;
  }
}

/** A connection whose pool gives out `client`; nothing opens. */
const fakeDb = (client: FakeClient): SqlPostgres => {
  const db = SqlPostgres.create('listen-fake')
    .configure({ host: 'localhost', database: 'x', user: 'x' })
    .attach();
  Object.defineProperty(db, 'connect', { value: () => Promise.resolve() });
  Object.defineProperty(db, 'native', { value: { connect: () => Promise.resolve(client) } });
  return db;
};

afterEach(() => {
  sqls.$testReset();
});

describe('listen', () => {
  test('[sql-t378] a channel that is not a plain identifier is refused before a client is taken', async () => {
    const client = new FakeClient();
    const db = fakeDb(client);
    await assert.rejects(
      db.listen('orders; DROP TABLE x', () => undefined),
      (e: unknown) => e instanceof DeveloperError && e.message.includes('plain lowercase'),
    );
    assert.deepEqual(client.statements, []);
  });

  test('[sql-t379] the notifications of the channel reach the handler until stop, which unlistens and gives the client back', async () => {
    const client = new FakeClient();
    const db = fakeDb(client);
    const payloads: string[] = [];
    const listener = await db.listen('leyyo_outbox', (payload) => {
      payloads.push(payload);
    });
    assert.deepEqual(client.statements, ['LISTEN leyyo_outbox']);
    client.emit('notification', { channel: 'leyyo_outbox', payload: 'a', processId: 1 });
    client.emit('notification', { channel: 'other', payload: 'b', processId: 1 });
    client.emit('notification', { channel: 'leyyo_outbox', processId: 1 });
    assert.deepEqual(payloads, ['a', '']);
    await listener.stop();
    assert.deepEqual(client.statements, ['LISTEN leyyo_outbox', 'UNLISTEN leyyo_outbox']);
    assert.equal(client.released, undefined);
    client.emit('notification', { channel: 'leyyo_outbox', payload: 'c', processId: 1 });
    assert.deepEqual(payloads, ['a', '']);
    await listener.stop();
    assert.equal(client.statements.length, 2);
  });

  test('[sql-t380] a broken client tells onLost once, is discarded and delivers nothing more', async () => {
    const client = new FakeClient();
    const db = fakeDb(client);
    const payloads: string[] = [];
    const lost: unknown[] = [];
    const listener = await db.listen(
      'leyyo_outbox',
      (payload) => {
        payloads.push(payload);
      },
      { onLost: (e) => lost.push(e) },
    );
    client.emit('error', new Error('Connection terminated unexpectedly'));
    client.emit('end');
    client.emit('notification', { channel: 'leyyo_outbox', payload: 'a', processId: 1 });
    assert.equal(lost.length, 1);
    assert.ok(lost[0] instanceof SqlUnavailableError);
    assert.equal(client.released, true);
    assert.deepEqual(payloads, []);
    await listener.stop();
    assert.deepEqual(client.statements, ['LISTEN leyyo_outbox']);
  });

  test('[sql-t381] a handler that throws is logged; the next notification still arrives', async () => {
    const client = new FakeClient();
    const db = fakeDb(client);
    const payloads: string[] = [];
    await db.listen('leyyo_outbox', (payload) => {
      payloads.push(payload);
      if (payload === 'a') {
        throw new Error('handler failed');
      }
    });
    client.emit('notification', { channel: 'leyyo_outbox', payload: 'a', processId: 1 });
    client.emit('notification', { channel: 'leyyo_outbox', payload: 'b', processId: 1 });
    assert.deepEqual(payloads, ['a', 'b']);
  });
});

describe.skipIf(!isSet)('listen on a PostgreSQL server', () => {
  vitestKit.useRealRun({
    package: '@leyyo/sql-postgres',
    target: 'PostgreSQL 16 (postgres:16-alpine)',
    kind: 'container',
  });
  afterEach(() => {
    config.$testReset();
  });

  test('[sql-t382] a NOTIFY of a transaction comes at its commit, none of a rollback; close ends the listener', async () => {
    config.load({ sources: [envSource()] });
    const db = SqlPostgres.create('pg-listen').configure(config.get(SqlPostgresConfig)).attach();
    await db.connect();
    const payloads: string[] = [];
    let lost = 0;
    await db.listen(
      'leyyo_listen_test',
      (payload) => {
        payloads.push(payload);
      },
      { onLost: () => lost++ },
    );
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.execute("SELECT pg_notify('leyyo_listen_test', 'rolled-back')");
        throw new SqlUnavailableError({ connection: 'test', op: 'test' });
      }),
    );
    await db.transaction(async (tx) => {
      await tx.execute("SELECT pg_notify('leyyo_listen_test', 'committed')");
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.deepEqual(payloads, []);
    });
    for (let index = 0; index < 50 && payloads.length === 0; index++) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(payloads, ['committed']);
    // The pool ends only when the listener gave its client back.
    await db.close();
    assert.equal(lost, 0);
  });
});
