import { afterEach, beforeEach, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { config, developerWarnings } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { sqls } from '@leyyo/sql';
import {
  SQL_SQLITE_CONFIG,
  SqlSqlite,
  sqliteFiles,
  type SqliteFileHolder,
} from '@leyyo/sql-sqlite';

let dir = '';
let file = '';

/** An ORM whose library brings its own SQLite, as the adapters of leyyo/orm-mono hold a file. */
const orm = (path: string, given: Partial<SqliteFileHolder> = {}): SqliteFileHolder => ({
  owner: 'the Prisma instance main',
  library: 'better-sqlite3',
  copy: 'better-sqlite3',
  file: path,
  isReadOnly: false,
  ...given,
});
const refused = testMatch.error({ code: 'leyyo.sql.sqlite.second-library' });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'leyyo-sqlite-second-'));
  file = join(dir, 'app.db');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.allSettled(sqls.list().map((db) => db.close()));
  sqls.$testReset();
  sqliteFiles.$testReset();
  developerWarnings.$testReset();
  config.$testReset();
  rmSync(dir, { recursive: true, force: true });
});

describe('two copies of SQLite on one file', () => {
  test('[sql-t471] another copy of SQLite on the file of a connection is refused, whichever comes first and however the path is written; a file of its own, the same copy, memory and a closed file are not', async () => {
    const db = SqlSqlite.create().configure({ file }).attach();
    // Attached, not open yet, and the file does not exist.
    assert.throws(
      () => sqliteFiles.hold(orm(file)),
      testMatch.error({
        code: 'leyyo.sql.sqlite.second-library',
        params: {
          owner: 'the Prisma instance main',
          library: 'better-sqlite3',
          other: 'the SQL connection main',
          otherLibrary: 'node:sqlite',
        },
      }),
    );
    symlinkSync(file, join(dir, 'dangling.db'));
    mkdirSync(join(dir, 'real'));
    symlinkSync(join(dir, 'real'), join(dir, 'linked'));
    for (const path of [relative(process.cwd(), file), join(dir, 'real/../app.db')]) {
      assert.throws(() => sqliteFiles.hold(orm(path)), refused, path);
    }
    assert.throws(() => sqliteFiles.hold(orm(join(dir, 'dangling.db'))), refused);
    await db.connect();
    assert.throws(() => sqliteFiles.hold(orm(join(dir, 'dangling.db'))), refused);
    sqliteFiles.hold(orm(join(dir, 'own.db')))();
    await db.close();
    sqls.$testReset();

    // The other one first: the connection fails when it opens, also with a `file:` URI.
    const letGo = sqliteFiles.hold(orm(join(dir, 'linked/late.db')));
    const late = join(dir, 'real/late.db');
    // Two instances of one library share its copy, two libraries do not.
    sqliteFiles.hold(orm(late))();
    assert.throws(
      () => sqliteFiles.hold(orm(late, { library: 'sqlite3', copy: 'sqlite3' })),
      refused,
    );
    const names = [late, `file:${late}`, `${pathToFileURL(late).href}?mode=rwc`];
    for (const [index, name] of names.entries()) {
      const second = SqlSqlite.create(`late-${String(index)}`)
        .configure({ file: name })
        .attach();
      await assert.rejects(second.connect(), refused, name);
    }
    letGo();
    letGo();
    await sqls.get('late-0').connect();

    // A database in memory is one of its own for each connection.
    for (const [index, name] of [':memory:', 'file::memory:', 'file:x?mode=memory'].entries()) {
      sqliteFiles.hold(orm(':memory:'));
      const memory = SqlSqlite.create(`memory-${String(index)}`)
        .configure({ file: name })
        .attach();
      await memory.connect();
    }
    // A failed open lets the file go.
    const missing = join(dir, 'missing.db');
    const reader = SqlSqlite.create('reader').configure({ file: missing, isReadOnly: true });
    await assert.rejects(reader.attach().connect());
    sqls.$testReset();
    sqliteFiles.hold(orm(missing))();
  });

  test('[sql-t472] two that only read the file need a reason outside development and test, from the option or SQL_SQLITE_SECOND_LIBRARY_REASON; no reason lets one that writes through', () => {
    const reader = orm(file, { isReadOnly: true });
    const attach = (options: object): void => {
      sqls.$testReset();
      SqlSqlite.create()
        .configure({ file, ...options })
        .attach();
    };
    const warn = vi.spyOn(developerWarnings, 'warn');
    try {
      vi.stubEnv('DEPLOY_ENV', 'production');
      const secondLibrary = { reason: 'the file is never written' };
      attach({ isReadOnly: true, secondLibrary: { reason: ' ' } });
      const unstated = testMatch.error({
        code: 'leyyo.sql.sqlite.second-library-refused',
        params: { environment: 'production' },
      });
      assert.throws(() => sqliteFiles.hold(reader), unstated);
      sqliteFiles.hold({ ...reader, reason: 'a dataset of the image' })();
      attach({ isReadOnly: true, secondLibrary });
      sqliteFiles.hold(reader)();
      testMatch.same(
        warn.mock.calls.map(([key, , params]) => [key, params?.['reason']]),
        [
          ['leyyo.sql.sqlite.second.library.exception', 'a dataset of the image'],
          ['leyyo.sql.sqlite.second.library.exception', 'the file is never written'],
        ],
      );

      assert.throws(() => sqliteFiles.hold(orm(file, secondLibrary)), refused);
      attach({ secondLibrary });
      assert.throws(() => sqliteFiles.hold(reader), refused);

      vi.stubEnv('DEPLOY_ENV', 'test');
      assert.throws(() => sqliteFiles.hold(reader), refused);
      attach({ isReadOnly: true });
      sqliteFiles.hold(reader)();

      vi.stubEnv('DEPLOY_ENV', 'production');
      config.load({
        sources: [
          testTool.source(
            {
              SQL_SQLITE_FILE: file,
              SQL_SQLITE_IS_READ_ONLY: 'true',
              SQL_SQLITE_SECOND_LIBRARY_REASON: 'never written',
            },
            'env',
          ),
        ],
      });
      sqls.$testReset();
      SqlSqlite.create().configure(SQL_SQLITE_CONFIG).attach();
      sqliteFiles.hold(reader)();
      assert.equal(warn.mock.lastCall?.[2]?.['reason'], 'never written');
    } finally {
      warn.mockRestore();
    }
  });
});
