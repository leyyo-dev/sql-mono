import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';

/** Whether the library was loaded. */
const library = vi.hoisted(() => ({ isLoaded: false }));

// A stand-in of the library that tells when it is loaded; no server is needed.
vi.mock('oracledb', () => {
  library.isLoaded = true;
  return { default: {} };
});

describe('the entries of the package', () => {
  test('[sql-t340] the main entry loads no oracledb; the /sdk entry gives it', async () => {
    await import('@leyyo/sql-oracle');
    assert.equal(library.isLoaded, false);
    const sdk = await import('@leyyo/sql-oracle/sdk');
    assert.equal(library.isLoaded, true);
    assert.equal(typeof sdk.oracledb, 'object');
  });
});
