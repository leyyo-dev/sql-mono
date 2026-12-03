import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';

/** The packages the package.json of this package names, by section. */
const manifest = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as Record<string, Record<string, string> | undefined>;

describe('the package', () => {
  test('[sql-t348] never depends on a driver: only its tests use them', () => {
    for (const section of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
      const drivers = Object.keys(manifest[section] ?? {}).filter((i) =>
        i.startsWith('@leyyo/sql-'),
      );
      assert.deepEqual(drivers, [], section);
    }
  });
});
