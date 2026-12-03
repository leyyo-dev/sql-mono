import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';

/** The packages the package.json of this package names, by section. */
const manifest = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as Record<string, Record<string, string> | undefined>;

describe('the package', () => {
  test('[sql-t343] never depends on @leyyo/app-infra, in no section', () => {
    for (const section of [
      'dependencies',
      'peerDependencies',
      'optionalDependencies',
      'devDependencies',
    ]) {
      assert.equal(manifest[section]?.['@leyyo/app-infra'], undefined, section);
    }
  });
});
