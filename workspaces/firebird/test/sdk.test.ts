import { describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';

/** Whether the library was loaded. */
const library = vi.hoisted(() => ({ isLoaded: false }));

// A stand-in of the library that tells when it is loaded; no server is needed.
vi.mock('node-firebird', () => {
  library.isLoaded = true;
  return { default: {} };
});

describe('the entries of the package', () => {
  test('[sql-t395] the main entry loads no node-firebird; the /sdk entry gives it', async () => {
    await import('@leyyo/sql-firebird');
    assert.equal(library.isLoaded, false);
    const sdk = await import('@leyyo/sql-firebird/sdk');
    assert.equal(library.isLoaded, true);
    assert.equal(typeof sdk.firebird, 'object');
  });
});
