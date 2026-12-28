import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import {
  SqlAuthenticationError,
  SqlDatabaseError,
  SqlDeadlockError,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlIsolationItems,
  SqlQueryError,
  SqlQuotaError,
  SqlRaisedError,
  SqlTimeoutError,
  SqlUnavailableError,
} from '@leyyo/sql';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported literal value and error class has an en text (the leyyo `txt` rule).
const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[sql-t103] every error class has a text', () => {
    const errors = texts['leyyo.sql.error'] ?? {};
    const classes = [
      SqlAuthenticationError,
      SqlDatabaseError,
      SqlDeadlockError,
      SqlDuplicateError,
      SqlIntegrityError,
      SqlQueryError,
      SqlQuotaError,
      SqlRaisedError,
      SqlTimeoutError,
      SqlUnavailableError,
    ];
    for (const cls of classes) {
      assert.equal(typeof errors[cls.name], 'string', cls.name);
    }
    testMatch.same(Object.keys(errors).sort(), classes.map((c) => c.name).sort());
  });

  test('[sql-t104] every isolation level has a text', () => {
    const levels = texts['leyyo.sql.SqlIsolation'] ?? {};
    for (const level of SqlIsolationItems) {
      assert.equal(typeof levels[level], 'string', level);
    }
    testMatch.same(Object.keys(levels).sort(), [...SqlIsolationItems].sort());
  });
});
