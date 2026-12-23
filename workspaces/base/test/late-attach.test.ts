import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  type BaseError,
  config,
  ConfigLoadError,
  connections,
  Injectable,
  logger,
  OnBootstrap,
  OnReady,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { SqlHost, sqls, SqlUnavailableError } from '@leyyo/sql';
import { FakeDatabase, fakeLibraryError } from './fake.ts';

afterEach(async () => {
  connections.$testReset();
  sqls.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

const FILE = { file: ':memory:' };

/** What the application's hooks of a test do; set by the test before the start. */
const steps: { bootstrap: () => Promise<void> | void; ready: () => Promise<void> | void } = {
  bootstrap: () => undefined,
  ready: () => undefined,
};

/** An application class whose bootstrap hook runs after `SqlHost` opened the connections. */
@Injectable()
class AppSetup {
  @OnBootstrap({ after: [SqlHost] })
  async attach(): Promise<void> {
    await steps.bootstrap();
  }

  @OnReady()
  async use(): Promise<void> {
    await steps.ready();
  }
}

/** An application class whose bootstrap hook says it runs before `SqlHost`. */
@Injectable()
class EarlySetup {
  @OnBootstrap({ before: [SqlHost] })
  attach(): void {
    FakeDatabase.create('early').configure(FILE).attach();
  }
}

function load(env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source(env, 'env')] });
}

describe('connections attached inside a bootstrap hook (record-39)', () => {
  test('[sql-t437] a connection attached in a bootstrap hook after the host opens on its first statement and has its health check', async () => {
    const infra = testTool.infra();
    load();
    let late: FakeDatabase | undefined;
    steps.bootstrap = () => {
      late = FakeDatabase.create('late').configure(FILE).attach();
    };
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([SqlHost, AppSetup]);
    await lifecycle.start();
    try {
      assert.ok(late !== undefined);
      assert.equal(late.isConnected, false);
      assert.equal(connections.find('sql', 'late')?.isIdle, true);
      assert.ok(infra.checks.has('sql-late'));
      await late.execute('SELECT 1');
      assert.equal(late.isConnected, true);
      assert.equal(late.clients.length, 1);
    } finally {
      await lifecycle.stop();
    }
    assert.equal(late.isConnected, false);
  });

  test('[sql-t438] an eager connection attached in a bootstrap hook is open before the ready hooks use it, opened once', async () => {
    load();
    let late: FakeDatabase | undefined;
    let wasOpenAtReady: boolean | undefined;
    steps.bootstrap = () => {
      late = FakeDatabase.create('late')
        .configure({ ...FILE, eager: true })
        .attach();
    };
    steps.ready = async () => {
      await late?.execute('SELECT 1');
      wasOpenAtReady = late?.isConnected;
    };
    const lifecycle = testTool.lifecycle([SqlHost, AppSetup]);
    await lifecycle.start();
    try {
      assert.equal(wasOpenAtReady, true);
      assert.equal(late?.clients.length, 1);
    } finally {
      await lifecycle.stop();
    }
    assert.equal(late.isConnected, false);
  });

  test('[sql-t439] an eager connection attached in a bootstrap hook that cannot open fails the start with SqlUnavailableError', async () => {
    load({ CONNECTIONS_START_TRIES: '1' });
    steps.bootstrap = () => {
      const late = FakeDatabase.create('late')
        .configure({ ...FILE, eager: true })
        .attach();
      late.failOpen = fakeLibraryError('unavailable', 'injected');
    };
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([SqlHost, AppSetup]);
    const error = (await testTool.rejectionOf(lifecycle.start())) as BaseError;
    testMatch.like(error.params, { target: 'SqlHost', member: 'connectLate' });
    assert.ok(error.$causes[0] instanceof SqlUnavailableError, String(error.$causes[0]));
    assert.equal(lifecycle.state, 'failed');
  });

  test('[sql-t440] a wrong config of a connection attached in a bootstrap hook fails the start', async () => {
    load();
    steps.bootstrap = () => {
      FakeDatabase.create('late').configure('sql.test.FakeConfig').attach();
    };
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([SqlHost, AppSetup]);
    const error = (await testTool.rejectionOf(lifecycle.start())) as BaseError;
    assert.ok(error.$causes[0] instanceof ConfigLoadError, String(error.$causes[0]));
  });

  test('[sql-t441] a connection attached while the application runs opens on its first statement and closes at shutdown', async () => {
    load();
    steps.bootstrap = () => undefined;
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([SqlHost, AppSetup]);
    await lifecycle.start();
    const late = FakeDatabase.create('runtime').configure(FILE).attach();
    try {
      await late.execute('SELECT 1');
      assert.equal(late.isConnected, true);
    } finally {
      await lifecycle.stop();
    }
    assert.equal(late.isConnected, false);
  });

  test('[sql-t442] an eager connection attached while the application runs that cannot open is logged as an error, and its statement fails', async () => {
    load({ CONNECTIONS_START_TRIES: '1' });
    steps.bootstrap = () => undefined;
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([SqlHost, AppSetup]);
    await lifecycle.start();
    const lines = logger.$testCapture();
    try {
      const late = FakeDatabase.create('runtime')
        .configure({ ...FILE, eager: true })
        .attach();
      late.failOpen = fakeLibraryError('unavailable', 'injected');
      await testTool.until(() =>
        lines.some((line) => line.message === 'A SQL connection attached after the start failed'),
      );
      assert.ok(
        (await testTool.rejectionOf(late.execute('SELECT 1'))) instanceof SqlUnavailableError,
      );
    } finally {
      await lifecycle.stop();
    }
  });

  test('[sql-t443] a bootstrap hook that says before: [SqlHost] attaches in time: the host opens it as any other', async () => {
    load();
    const lifecycle = testTool.lifecycle([SqlHost, EarlySetup]);
    await lifecycle.start();
    try {
      assert.equal(connections.find('sql', 'early')?.isIdle, true);
      await sqls.get('early').execute('SELECT 1');
    } finally {
      await lifecycle.stop();
    }
  });

  test('[sql-t444] a connection attached after the shutdown is not opened', async () => {
    load();
    steps.bootstrap = () => undefined;
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([SqlHost, AppSetup]);
    await lifecycle.start();
    await lifecycle.stop();
    const late = FakeDatabase.create('after')
      .configure({ ...FILE, eager: true })
      .attach();
    await testTool.flush();
    assert.equal(late.isConnected, false);
    assert.equal(late.clients.length, 0);
  });
});
