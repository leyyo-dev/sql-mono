import { describe, expect, it } from 'vitest';
import {
  SqlAuthenticationError,
  SqlDatabaseError,
  SqlDeadlockError,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlIsolationItems,
  SqlQueryError,
  SqlRaisedError,
  SqlTimeoutError,
  SqlUnavailableError,
} from '@leyyo/sql';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported literal value and error class has an en text (the leyyo `txt` rule).
const texts = en as Record<string, Record<string, string> | undefined>;

describe('[2.1] en texts', () => {
  it('[2.1.1] every error class has a text', () => {
    const errors = texts['leyyo.sql.error'] ?? {};
    const classes = [
      SqlAuthenticationError,
      SqlDatabaseError,
      SqlDeadlockError,
      SqlDuplicateError,
      SqlIntegrityError,
      SqlQueryError,
      SqlRaisedError,
      SqlTimeoutError,
      SqlUnavailableError,
    ];
    for (const cls of classes) {
      expect(errors[cls.name], cls.name).toBeTypeOf('string');
    }
    expect(Object.keys(errors).sort()).toEqual(classes.map((c) => c.name).sort());
  });

  it('[2.1.2] every isolation level has a text', () => {
    const levels = texts['leyyo.sql.SqlIsolation'] ?? {};
    for (const level of SqlIsolationItems) {
      expect(levels[level], level).toBeTypeOf('string');
    }
    expect(Object.keys(levels).sort()).toEqual([...SqlIsolationItems].sort());
  });
});
