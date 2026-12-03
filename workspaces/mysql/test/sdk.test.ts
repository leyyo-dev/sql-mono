import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';

/** Whether the library was loaded. */
const library = vi.hoisted(() => ({ isLoaded: false }));

// A stand-in of the library that tells when it is loaded; no server is needed.
vi.mock('mysql2/promise', () => {
  library.isLoaded = true;
  return { default: {} };
});

describe('the entries of the package', () => {
  test('[sql-t338] the main entry loads no mysql2; the /sdk entry gives it', async () => {
    await import('@leyyo/sql-mysql');
    assert.equal(library.isLoaded, false);
    const sdk = await import('@leyyo/sql-mysql/sdk');
    assert.equal(library.isLoaded, true);
    assert.equal(typeof sdk.mysql, 'object');
  });
});
