import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { Container, Injectable, packageGuard } from '@leyyo/core';
import { sqlLayerConnections, sqls } from '@leyyo/sql';
import { FakeDatabase } from './fake.ts';
import { attachHere, createHere } from './fixtures/attacher.ts';

afterEach(() => {
  sqls.$testReset();
  packageGuard.$testReset('@test/attacher');
});

describe('only the application attaches (prv.6.5, prv.6.6)', () => {
  test('[sql-t39] an attach while the container creates an instance is refused', () => {
    @Injectable()
    class Opener {
      readonly opened = FakeDatabase.create('in-ctor').configure({ file: ':memory:' }).attach();
    }
    assert.throws(
      () => new Container().get(Opener),
      testMatch.error({ code: 'leyyo.core.pool.attach-in-construction' }),
    );
  });

  test('[sql-t40] an attach from the code of another package is refused', () => {
    packageGuard.register(
      '@test/attacher',
      new URL('./fixtures/attacher.ts', import.meta.url).href,
    );
    assert.throws(
      () => attachHere(FakeDatabase.create('from-lib').configure({ file: ':memory:' })),
      testMatch.error({ code: 'leyyo.core.pool.attach-from-package' }),
    );
  });

  test('[sql-t512] a database another area builds for itself is not built again by the pool when that build failed', () => {
    assert.throws(
      () => FakeDatabase.create('own').$leyyo.build(),
      testMatch.error({ code: 'leyyo.sql.missing-options' }),
    );
    assert.deepEqual(sqls.list(), []);
  });

  test('[sql-t41] another package builds a connection it owns through sqlLayerConnections.build: no attach, not in the pool', () => {
    packageGuard.register(
      '@test/attacher',
      new URL('./fixtures/attacher.ts', import.meta.url).href,
    );
    const built = createHere(() =>
      sqlLayerConnections.build(FakeDatabase, 'orm-own', { file: ':memory:' }),
    );
    assert.ok(built instanceof FakeDatabase);
    assert.equal(sqls.find('orm-own'), undefined);
  });
});
