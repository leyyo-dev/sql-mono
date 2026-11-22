import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { packageGuard, type DeveloperError } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import '@leyyo/sql-migrate';

describe('one copy per process', () => {
  test('[sql-t151] the key is set on globalThis under the shared symbol', () => {
    assert.equal(
      (globalThis as Record<symbol, unknown>)[Symbol.for('@leyyo/sql-migrate/registry')],
      true,
    );
    assert.equal(packageGuard.has('@leyyo/sql-migrate'), true);
  });

  test('[sql-t152] importing the package again throws a duplicate-package error with its name', async () => {
    vi.resetModules();
    packageGuard.$testReset('@leyyo/core');
    const error = await testTool.rejectionOf(import('@leyyo/sql-migrate'));
    assert.equal((error as DeveloperError).code, 'leyyo.core.package.duplicate');
    assert.equal((error as DeveloperError).params['packageName'], '@leyyo/sql-migrate');
  });
});
