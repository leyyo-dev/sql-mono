import { readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { deployment, DeveloperError, developerWarnings, testResets } from '@leyyo/core';
import { sqls } from '@leyyo/sql';
import type { SqlSqliteOptions } from './config/sqlite.config.ts';

/** Who opens a SQLite file, and with which copy of SQLite. */
export interface SqliteFileHolder {
  /** Its name for the errors, e.g. `the Prisma instance main`. */
  readonly owner: string;
  /** The library that brings its SQLite, for the errors: `node:sqlite`, `better-sqlite3`. */
  readonly library: string;
  /** What tells that copy of SQLite from another: the loaded module of the library. */
  readonly copy: unknown;
  /** The path as the library opens it; `:memory:` and an empty one are no file. */
  readonly file: string;
  /** Whether the file is opened for reading only. */
  readonly isReadOnly: boolean;
  /** `secondLibrary.reason` of its settings. */
  readonly reason?: string | undefined;
}

/**
 * The SQLite files this process has open, and with which copy of SQLite: two copies in one process
 * do not see each other's POSIX file locks, and closing a file in one drops the locks of the other
 * (section 2.3 of https://www.sqlite.org/howtocorrupt.html), so both write at once and damage the
 * file. The driver holds its files here, and so do the ORM adapters of leyyo/orm-mono whose library
 * brings a SQLite of its own.
 * @internal
 */
export interface SqliteFiles {
  /**
   * Holds a file for as long as it is open; call it before the library opens the file, and the
   * function it returns once the file is closed (again does nothing). An attached `SqlSqlite`
   * counts also before it opens.
   * @throws {DeveloperError} `leyyo.sql.sqlite.second-library` when another copy of SQLite has the
   * file and one of the two may write it, `leyyo.sql.sqlite.second-library-refused` when both only
   * read it and none says why that is fine (outside development and test).
   */
  hold(holder: SqliteFileHolder): () => void;
  /** The holder of a connection of `SqlSqlite`, from its name and options. */
  connectionOf(name: string, options: SqlSqliteOptions): SqliteFileHolder;
  /** Only for tests: forgets every held file. */
  $testReset(): void;
}

/** What tells the copy of SQLite built into Node.js from the others. */
const NODE_SQLITE = 'node:sqlite';

/** The parts of a `file:` name of SQLite: its path (after an authority) and its query. */
const FILE_URI = /^file:(?:\/\/[^/?#]*)?([^?#]*)(?:\?([^#]*))?/;

class SqliteFilesImpl implements SqliteFiles {
  private readonly _held = new Set<SqliteFileHolder>();

  constructor() {
    testResets.register('leyyo.sql.sqlite.sqliteFiles', () => {
      this.$testReset();
    });
  }

  hold(holder: SqliteFileHolder): () => void {
    if (!this._isFile(holder.file)) {
      return () => undefined;
    }
    // Absolute from now on: the working directory of the process may change.
    const held = { ...holder, file: resolve(holder.file) };
    for (const other of [...this._held, ...this._attachedOf(held)]) {
      if (other.copy !== held.copy && this._realOf(other.file) === this._realOf(held.file)) {
        this._check(held, other);
      }
    }
    this._held.add(held);
    return () => {
      this._held.delete(held);
    };
  }

  connectionOf(name: string, options: SqlSqliteOptions): SqliteFileHolder {
    return {
      owner: `the SQL connection ${name}`,
      library: NODE_SQLITE,
      copy: NODE_SQLITE,
      file: this._pathOf(options.file),
      isReadOnly: options.isReadOnly ?? false,
      reason: options.secondLibrary?.reason,
    };
  }

  $testReset(): void {
    this._held.clear();
  }

  /** The attached connections of the driver, also those not open yet; none for the driver itself. */
  private _attachedOf(holder: SqliteFileHolder): SqliteFileHolder[] {
    if (holder.copy === NODE_SQLITE) {
      return [];
    }
    return sqls
      .list()
      .filter((i) => i.tech === 'sqlite')
      .map((i) => this.connectionOf(i.name, i.$leyyo.options() as SqlSqliteOptions))
      .filter((i) => this._isFile(i.file));
  }

  /** Refuses two holders of one file, or lets two that only read it through with a reason. */
  private _check(holder: SqliteFileHolder, other: SqliteFileHolder): void {
    const params = {
      file: this._realOf(holder.file),
      owner: holder.owner,
      library: holder.library,
      other: other.owner,
      otherLibrary: other.library,
    };
    if (!holder.isReadOnly || !other.isReadOnly) {
      throw new DeveloperError(
        'leyyo.sql.sqlite.second-library',
        `A SQLite file would be open with two copies of SQLite in one process: ${holder.owner} (${holder.library}) and ${other.owner} (${other.library})`,
        {
          ...params,
          hint: "Two copies of SQLite in one process do not see each other's file locks, and closing the file in one drops the locks of the other: both write at the same time and damage the file, with WAL too (section 2.3 of https://www.sqlite.org/howtocorrupt.html). No reason lifts this.",
          fix: 'Open the file with one library: use one of the two for all of it, or put on a SqlSqlite what runs on its connection (OrmDrizzle, OrmMikroorm, knex, Kysely).\nOr give one of them a file of its own, or run it in a process of its own: the locks hold between processes.',
        },
      );
    }
    const hint =
      "Two copies of SQLite in one process drop each other's file locks. Both only read, so the file is safe, but while another process writes it a transaction may read half of a change.";
    const environment = deployment.environment;
    const reason = [holder.reason, other.reason].find((i) => i !== undefined && i.trim() !== '');
    if (reason === undefined && environment !== 'development' && environment !== 'test') {
      throw new DeveloperError(
        'leyyo.sql.sqlite.second-library-refused',
        `A SQLite file would be read with two copies of SQLite in one process: ${holder.owner} (${holder.library}) and ${other.owner} (${other.library})`,
        {
          ...params,
          environment,
          hint,
          fix: "When nobody writes the file while the application runs, say so; one line is enough:\nSQL_SQLITE_SECOND_LIBRARY_REASON='the file is never written'\n(SQL_SQLITE_<NAME>_SECOND_LIBRARY_REASON for a name other than main, or secondLibrary: { reason: 'the file is never written' } in the options of one of the two).\nOtherwise read the file with one library.",
        },
      );
    }
    developerWarnings.warn(
      'leyyo.sql.sqlite.second.library.exception',
      `A SQLite file is read with two copies of SQLite in one process: ${holder.owner} (${holder.library}) and ${other.owner} (${other.library})`,
      {
        ...params,
        environment,
        ...(reason === undefined ? {} : { reason }),
        hint,
        fix: 'Read the file with one library, or keep it unwritten while the application runs.',
      },
    );
  }

  /** Whether a path is a file: not a database in memory nor a temporary one. */
  private _isFile(path: string): boolean {
    return path !== '' && path !== ':memory:';
  }

  /**
   * The path of a name as `node:sqlite` reads it: `file:` starts a URI (`file:./app.db?mode=ro`),
   * which may be a database in memory (then empty).
   */
  private _pathOf(name: string): string {
    const uri = FILE_URI.exec(name);
    if (uri === null) {
      return name;
    }
    if (new URLSearchParams(uri[2]).get('mode') === 'memory') {
      return '';
    }
    const path = uri[1] ?? '';
    try {
      return decodeURIComponent(path);
    } catch {
      // A `%` that starts no escape; SQLite takes the name in its own way.
      return path;
    }
  }

  /** The real path, links resolved, also of a file that does not exist yet. */
  private _realOf(path: string): string {
    try {
      return realpathSync.native(path);
    } catch (e) {
      const parent = dirname(path);
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || parent === path) {
        return path;
      }
      const target = this._targetOf(path);
      return target === undefined
        ? resolve(this._realOf(parent), basename(path))
        : this._realOf(resolve(parent, target));
    }
  }

  /** What a link points to; `undefined` for no link. */
  private _targetOf(path: string): string | undefined {
    try {
      return readlinkSync(path);
    } catch {
      return undefined;
    }
  }
}

/** The SQLite files this process has open, and with which copy of SQLite. */
export const sqliteFiles: SqliteFiles = new SqliteFilesImpl();
