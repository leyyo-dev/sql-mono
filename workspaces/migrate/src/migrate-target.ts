import { config, DeveloperError, logger } from '@leyyo/core';
import {
  SqlDeadlockError,
  SqlTimeoutError,
  type SqlBase,
  type SqlExecutor,
  type SqlParams,
  type SqlTransaction,
} from '@leyyo/sql';
import {
  migrateLock,
  sqlSplitter,
  type MigrateHistoryRow,
  type MigrateKind,
  type MigrateSession,
  type MigrateStep,
  type MigrateTarget,
} from '@leyyo/migrate';
import { retryTool } from '@leyyo/util-retry';
import { SqlMigrateConfig } from './config/migrate.config.ts';

const log = logger.named('leyyo.sql.SqlMigrateTarget');

/** The history table on every connection. */
const TABLE = 'leyyo_migrations';

/** What differs between the databases: the history's DDL, the lock and the transaction of a step. */
interface SqlMigrateDialect {
  /**
   * Whether the database rolls back DDL, so a step runs in a transaction of its own (a savepoint
   * of the transaction that holds the lock).
   */
  readonly isTransactional: boolean;
  /** Creates the history when it is missing. */
  readonly history: string;
  /** Counts the history tables (`n`), for a database without `IF NOT EXISTS`. */
  readonly historyCount?: string;
  /**
   * Counts the history tables (`n`) for the read without the lock, where `historyCount` is not
   * given: a select of a missing table would fail (and fill the server's log at every start).
   */
  readonly historyFound?: string;
  /**
   * Takes the lock; it waits while another process holds it. None with `isLockStore`, and where
   * the transaction the steps run in is the lock from its start (SQLite).
   */
  readonly lock?: string;
  /** Whether the lock statement's answer says the lock was taken. */
  readonly isLocked?: (row: Readonly<Record<string, unknown>> | undefined) => boolean;
  /** Gives the lock back before the transaction that holds it ends (a lock of the session). */
  readonly unlock?: string;
  /** Whether the lock is taken before the history is created (else after). */
  readonly isLockFirst: boolean;
  /** Creates the table of the lock when it is missing, for a database that can only lock a table. */
  readonly lockTable?: { readonly create: string; readonly count: string };
  /**
   * The lock an earlier version of this package held, taken and given back once the lock is held: a
   * pod of that version that still runs is waited for, and its rows are read then.
   */
  readonly previousLock?: string;
  /** A statement that shows the connection of the lock is alive (`SELECT 1` when left out). */
  readonly probe?: string;
  /** The savepoint statements of a step in a transactional database. */
  readonly savepoint?: {
    readonly save: string;
    readonly rollback: string;
    readonly release?: string;
  };
  /** Records a step: kind, version, name, checksum, applied at, duration in ms. */
  readonly insert: string;
  /** The time of `applied_at` as the library binds it. */
  readonly timeOf?: (date: Date) => unknown;
  /** The parameters of `insert` for a database that binds them by name (Spanner). */
  readonly bind?: (values: readonly unknown[]) => SqlParams;
  /**
   * The lock of `@leyyo/lock` (`migrateLock` of `@leyyo/migrate`, in the lock store the
   * application attaches) in place of the database's own, for a database whose transactions
   * cannot stay open while the steps run (Spanner ends an idle one after 10 seconds, and runs
   * schema changes outside transactions).
   */
  readonly isLockStore?: boolean;
}

/** The end of the kind of a history row that says a step began and is not recorded yet. */
const OPEN = '-open';
const HALF_FIX =
  'Undo by hand the statements that were applied, then run the migrations again. Keep one schema statement per step on this database.';
/** The tries again of the history's create after it conflicted with a schema change at the same time. */
const CREATE_RETRIES = 4;
const COLUMNS = 'kind, version, name, checksum, applied_at, duration_ms';
const SAVEPOINT = {
  save: 'SAVEPOINT leyyo_step',
  rollback: 'ROLLBACK TO SAVEPOINT leyyo_step',
  release: 'RELEASE SAVEPOINT leyyo_step',
};
const resultOf = (key: string) => (row: Readonly<Record<string, unknown>> | undefined) =>
  Number(lowered(row ?? {})[key]);

/** Column names as lowercase keys (Oracle answers in uppercase). */
function lowered(row: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key.toLowerCase(), value]));
}

const DIALECTS: Readonly<Record<string, SqlMigrateDialect>> = {
  postgres: {
    isTransactional: true,
    history: `CREATE TABLE IF NOT EXISTS ${TABLE} (kind varchar(16) NOT NULL, version bigint NOT NULL, name varchar(255) NOT NULL, checksum char(64), applied_at timestamptz NOT NULL, duration_ms integer NOT NULL, PRIMARY KEY (kind, version))`,
    historyFound: `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = '${TABLE}'`,
    // A lock of the transaction, given back when it ends.
    lock: `SELECT pg_advisory_xact_lock(hashtext('${TABLE}'))`,
    isLockFirst: true,
    savepoint: SAVEPOINT,
    insert: `INSERT INTO ${TABLE} (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6)`,
  },
  sqlite: {
    isTransactional: true,
    history: `CREATE TABLE IF NOT EXISTS ${TABLE} (kind text NOT NULL, version integer NOT NULL, name text NOT NULL, checksum text, applied_at text NOT NULL, duration_ms integer NOT NULL, PRIMARY KEY (kind, version))`,
    historyFound: `SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = '${TABLE}'`,
    // No lock statement: a transaction of `@leyyo/sql-sqlite` starts with BEGIN IMMEDIATE, which
    // takes the file's write lock and waits for it (`busyTimeoutMs`). So the history is read and
    // created under the lock; a statement that took it later, after a read, would never wait.
    isLockFirst: true,
    savepoint: SAVEPOINT,
    insert: `INSERT INTO ${TABLE} (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`,
    timeOf: (date) => date.toISOString(),
  },
  mssql: {
    isTransactional: true,
    history: `IF OBJECT_ID(N'${TABLE}', N'U') IS NULL CREATE TABLE ${TABLE} (kind nvarchar(16) NOT NULL, version bigint NOT NULL, name nvarchar(255) NOT NULL, checksum char(64) NULL, applied_at datetime2(3) NOT NULL, duration_ms int NOT NULL, CONSTRAINT pk_${TABLE} PRIMARY KEY (kind, version))`,
    historyFound: `SELECT CASE WHEN OBJECT_ID(N'${TABLE}', N'U') IS NULL THEN 0 ELSE 1 END AS n`,
    lock: `DECLARE @result int; EXEC @result = sp_getapplock @Resource = N'${TABLE}', @LockMode = N'Exclusive', @LockOwner = N'Transaction', @LockTimeout = -1; SELECT @result AS result`,
    isLocked: (row) => resultOf('result')(row) >= 0,
    isLockFirst: true,
    savepoint: { save: 'SAVE TRANSACTION leyyo_step', rollback: 'ROLLBACK TRANSACTION leyyo_step' },
    insert: `INSERT INTO ${TABLE} (${COLUMNS}) VALUES (@p0, @p1, @p2, @p3, @p4, @p5)`,
  },
  mysql: {
    isTransactional: false,
    history: `CREATE TABLE IF NOT EXISTS ${TABLE} (kind varchar(16) NOT NULL, version bigint NOT NULL, name varchar(255) NOT NULL, checksum char(64) NULL, applied_at datetime(3) NOT NULL, duration_ms int NOT NULL, PRIMARY KEY (kind, version))`,
    historyFound: `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '${TABLE}'`,
    // GET_LOCK names are of the server, so the database is part of the name.
    lock: `SELECT GET_LOCK(CONCAT('${TABLE}.', DATABASE()), -1) AS result`,
    isLocked: (row) => resultOf('result')(row) === 1,
    unlock: `SELECT RELEASE_LOCK(CONCAT('${TABLE}.', DATABASE()))`,
    isLockFirst: true,
    insert: `INSERT INTO ${TABLE} (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`,
  },
  cockroachdb: {
    // DDL in an explicit transaction is not atomic in CockroachDB (a schema change commits on its
    // own, and mixing it with writes may fail), so the steps run beside the lock, each on its own.
    isTransactional: false,
    history: `CREATE TABLE IF NOT EXISTS ${TABLE} (kind varchar(16) NOT NULL, version bigint NOT NULL, name varchar(255) NOT NULL, checksum char(64), applied_at timestamptz NOT NULL, duration_ms integer NOT NULL, PRIMARY KEY (kind, version))`,
    historyFound: `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = '${TABLE}'`,
    // CockroachDB has no hashtext(); the key is fnv64a of the database and the table, since its
    // advisory locks are of the cluster, not of a database.
    lock: `SELECT pg_advisory_xact_lock(fnv64a(current_database() || '.${TABLE}')::INT8)`,
    isLockFirst: true,
    insert: `INSERT INTO ${TABLE} (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6)`,
  },
  yugabytedb: {
    // DDL inside a transaction block is a preview of YugabyteDB, so the steps run beside the lock.
    isTransactional: false,
    history: `CREATE TABLE IF NOT EXISTS ${TABLE} (kind varchar(16) NOT NULL, version bigint NOT NULL, name varchar(255) NOT NULL, checksum char(64), applied_at timestamptz NOT NULL, duration_ms integer NOT NULL, PRIMARY KEY (kind, version))`,
    historyFound: `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = '${TABLE}'`,
    lock: `SELECT pg_advisory_xact_lock(hashtext('${TABLE}'))`,
    isLockFirst: true,
    insert: `INSERT INTO ${TABLE} (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6)`,
  },
  tidb: {
    // TiDB is MySQL's: DDL commits on its own, GET_LOCK is of the server.
    isTransactional: false,
    history: `CREATE TABLE IF NOT EXISTS ${TABLE} (kind varchar(16) NOT NULL, version bigint NOT NULL, name varchar(255) NOT NULL, checksum char(64) NULL, applied_at datetime(3) NOT NULL, duration_ms int NOT NULL, PRIMARY KEY (kind, version))`,
    historyFound: `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = '${TABLE}'`,
    lock: `SELECT GET_LOCK(CONCAT('${TABLE}.', DATABASE()), -1) AS result`,
    isLocked: (row) => resultOf('result')(row) === 1,
    unlock: `SELECT RELEASE_LOCK(CONCAT('${TABLE}.', DATABASE()))`,
    isLockFirst: true,
    insert: `INSERT INTO ${TABLE} (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`,
  },
  spanner: {
    isTransactional: false,
    history: `CREATE TABLE IF NOT EXISTS ${TABLE} (kind STRING(16) NOT NULL, version INT64 NOT NULL, name STRING(255) NOT NULL, checksum STRING(64), applied_at TIMESTAMP NOT NULL, duration_ms INT64 NOT NULL) PRIMARY KEY (kind, version)`,
    historyCount: `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = '' AND table_name = '${TABLE}'`,
    isLockFirst: false,
    insert: `INSERT INTO ${TABLE} (${COLUMNS}) VALUES (@kind, @version, @name, @checksum, @appliedAt, @durationMs)`,
    bind: ([kind, version, name, checksum, appliedAt, durationMs]) => ({
      kind,
      version,
      name,
      checksum,
      appliedAt,
      durationMs,
    }),
    isLockStore: true,
  },
  oracle: {
    isTransactional: false,
    history: `CREATE TABLE ${TABLE} (kind varchar2(16) NOT NULL, version number(19) NOT NULL, name varchar2(255) NOT NULL, checksum char(64), applied_at timestamp with time zone NOT NULL, duration_ms number(10) NOT NULL, CONSTRAINT pk_${TABLE} PRIMARY KEY (kind, version))`,
    historyCount: `SELECT COUNT(*) AS n FROM user_tables WHERE table_name = UPPER('${TABLE}')`,
    // A table of its own: a step's DDL commits by itself, so its history row must be committed with
    // it, from another connection than the one that holds the lock. The lock on the history would
    // allow only its holder to write it, and a process that died took the rows of its steps along.
    lockTable: {
      create: `CREATE TABLE ${TABLE}_lock (id number(1))`,
      count: `SELECT COUNT(*) AS n FROM user_tables WHERE table_name = UPPER('${TABLE}_lock')`,
    },
    lock: `LOCK TABLE ${TABLE}_lock IN EXCLUSIVE MODE`,
    previousLock: `LOCK TABLE ${TABLE} IN EXCLUSIVE MODE`,
    probe: 'SELECT 1 FROM dual',
    isLockFirst: false,
    insert: `INSERT INTO ${TABLE} (${COLUMNS}) VALUES (:1, :2, :3, :4, :5, :6)`,
  },
  firebird: {
    // DDL takes effect only when its transaction commits, so the steps run beside the lock.
    isTransactional: false,
    history: `CREATE TABLE ${TABLE} (kind varchar(16) NOT NULL, version bigint NOT NULL, name varchar(255) NOT NULL, checksum char(64), applied_at timestamp NOT NULL, duration_ms integer NOT NULL, CONSTRAINT pk_${TABLE} PRIMARY KEY (kind, version))`,
    // Firebird 5 has no IF NOT EXISTS; unquoted names are stored in capitals, padded with blanks.
    historyCount: `SELECT COUNT(*) AS n FROM RDB$RELATIONS WHERE TRIM(RDB$RELATION_NAME) = UPPER('${TABLE}')`,
    // Firebird has no advisory lock, no LOCK TABLE, and node-firebird cannot reserve a table
    // when the transaction starts. The lock is a row of the history that is never committed: its
    // key waits for the transaction that holds it (WAIT mode), the unlock deletes it before the
    // commit, and a broken connection rolls it back. The other connections read committed rows
    // only, so the steps never see it.
    lock: `INSERT INTO ${TABLE} (${COLUMNS}) VALUES ('lock', 0, 'lock', NULL, CURRENT_TIMESTAMP, 0)`,
    unlock: `DELETE FROM ${TABLE} WHERE kind = 'lock' AND version = 0`,
    probe: 'SELECT 1 FROM RDB$DATABASE',
    isLockFirst: false,
    insert: `INSERT INTO ${TABLE} (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?)`,
  },
};

/** The mark of a step that began (`_begin`). */
interface OpenStep {
  readonly kind: string;
  readonly version: number;
  /** Whether an earlier run left it. */
  readonly isAgain: boolean;
}

/** What a run did so far, for the all-or-nothing migrations. */
interface RunState {
  /** The versions of the migrations the run applied, in order. */
  readonly migrations: number[];
  /** Whether the step that failed was a migration. */
  isMigrationFailed: boolean;
}

/** A transaction held open by code outside it, until `end`. */
interface HeldTransaction {
  readonly tx: SqlTransaction;
  /** Runs `last` in the transaction (when given) and commits it. */
  end(last?: string): Promise<void>;
}

/**
 * The SQL side of the engine: the history, the lock and the transaction of a step on one
 * connection.
 * @internal
 */
export class SqlMigrateTarget implements MigrateTarget<SqlBase> {
  readonly area = 'sql';
  readonly tech: string;
  readonly name: string;
  private readonly _dialect: SqlMigrateDialect;

  /** @throws {DeveloperError} `leyyo.sql.migrate.unsupported-tech` for a type it has no dialect of. */
  constructor(private readonly _db: SqlBase) {
    this.tech = _db.tech;
    this.name = _db.name;
    const dialect = DIALECTS[_db.tech];
    if (dialect === undefined) {
      throw new DeveloperError(
        'leyyo.sql.migrate.unsupported-tech',
        `Migrations do not support the ${_db.tech} connection ${_db.name}`,
        {
          tech: _db.tech,
          connection: _db.name,
          supported: Object.keys(DIALECTS),
          hint: 'The history table and the lock are written for each database.',
          fix: `Use a connection of ${Object.keys(DIALECTS).join(', ')}.`,
        },
      );
    }
    this._dialect = dialect;
  }

  /**
   * The history without the lock, on the connection: an empty list while the table is missing,
   * which it never creates.
   */
  async applied(): Promise<readonly MigrateHistoryRow[]> {
    const found = this._dialect.historyCount ?? this._dialect.historyFound;
    if (found !== undefined) {
      const { rows } = await this._db.execute(found);
      if (Number(lowered(rows[0] ?? {})['n']) === 0) {
        return [];
      }
    }
    return this._read(this._db);
  }

  /** Holds the lock of the connection while `work` runs, with the history created when it is missing. */
  async locked<T>(work: (session: MigrateSession<SqlBase>) => Promise<T>): Promise<T> {
    if (this._dialect.isLockStore === true) {
      return this._lockedByLockStore(work);
    }
    return this._dialect.isTransactional
      ? this._lockedInTransaction(work)
      : this._lockedBeside(work);
  }

  /**
   * PostgreSQL, SQL Server, SQLite: one transaction holds the lock and every step runs in it, each
   * in a savepoint; the steps applied before a failure are committed.
   */
  private async _lockedInTransaction<T>(
    work: (session: MigrateSession<SqlBase>) => Promise<T>,
  ): Promise<T> {
    const db = this._db;
    const dialect = this._dialect;
    const state: RunState = { migrations: [], isMigrationFailed: false };
    const isAllOrNothing = this._isAllOrNothing();
    let failure: { readonly error: unknown } | undefined;
    let result: T | undefined;
    try {
      // Inside the work every statement of the connection joins the transaction (`execute`, the
      // `db` of a step in code), so the steps and the history run on its one connection.
      await db.transaction(async () => {
        if (dialect.isLockFirst) {
          await this._lock(db);
          await db.execute(dialect.history);
        } else {
          await db.execute(dialect.history);
          await this._lock(db);
        }
        try {
          result = await work(this._session(db, state));
        } catch (e) {
          failure = { error: e };
          if (isAllOrNothing && state.isMigrationFailed) {
            // Thrown inside, the transaction is rolled back: the migrations of the run before the
            // failed one and their rows of the history go with it.
            throw e;
          }
        }
      });
    } catch (e) {
      // A commit that fails after a failed step (a transaction the database doomed) reports the
      // step's error, which says why.
      throw failure === undefined ? e : failure.error;
    }
    if (failure !== undefined) {
      throw failure.error;
    }
    return result as T;
  }

  /** `SQL_MIGRATE_IS_ALL_OR_NOTHING`, read when a run takes the lock. */
  private _isAllOrNothing(): boolean {
    return config.get(SqlMigrateConfig).isAllOrNothing;
  }

  /**
   * Refuses a migration on a database that does not roll back schema changes while the setting is
   * on: before its first step, so nothing is applied.
   * @throws {DeveloperError} `leyyo.sql.migrate.all-or-nothing-unsupported`.
   */
  private _assertAllOrNothing(): void {
    if (this._dialect.isTransactional || !this._isAllOrNothing()) {
      return;
    }
    throw new DeveloperError(
      'leyyo.sql.migrate.all-or-nothing-unsupported',
      `The ${this.tech} connection ${this.name} cannot take back the migrations of a run`,
      {
        tech: this.tech,
        connection: this.name,
        hint: 'This database commits each schema statement on its own, so the migrations applied before a failure cannot be rolled back.',
        fix: 'Unset SQL_MIGRATE_IS_ALL_OR_NOTHING for this application, or keep its migrations on PostgreSQL, SQL Server or SQLite.',
      },
    );
  }

  /**
   * MySQL, Oracle, Firebird: DDL commits on its own, so a transaction on one connection only holds the lock
   * while the steps run on the others of the pool, each committed as it ends.
   */
  private async _lockedBeside<T>(
    work: (session: MigrateSession<SqlBase>) => Promise<T>,
  ): Promise<T> {
    const db = this._db;
    const dialect = this._dialect;
    if (!dialect.isLockFirst) {
      await this._ensureHistory();
    }
    if (dialect.lockTable !== undefined) {
      await this._ensureTable(dialect.lockTable.create, dialect.lockTable.count);
    }
    // No step ran yet, so a conflict with the other run's changes to the tables is tried again.
    const held = await retryTool.run(() => this._hold(), {
      times: CREATE_RETRIES,
      isRetryable: (e) => e instanceof SqlDeadlockError,
    });
    try {
      if (dialect.isLockFirst) {
        await this._ensureHistory();
      }
      const { previousLock } = dialect;
      if (previousLock !== undefined) {
        await db.transaction((tx) => tx.execute(previousLock));
      }
      const session = this._session(db);
      return await work({
        applied: () => session.applied(),
        apply: async (step) => {
          // The connection of the lock is idle while a step runs and may be cut meanwhile; another
          // process holds the lock then, so no step begins without it.
          await held.tx.execute(dialect.probe ?? 'SELECT 1');
          return session.apply(step);
        },
      });
    } finally {
      await held.end(dialect.unlock);
    }
  }

  /**
   * Spanner: the lock of `@leyyo/lock` (`migrateLock`, in the lock store the application
   * attaches) in place of the database's own; the steps run on the connection, each on its own.
   * @throws {DeveloperError} when the application attached no lock store (`LockRecords`, `LockCache` or `locks.attach`).
   */
  private async _lockedByLockStore<T>(
    work: (session: MigrateSession<SqlBase>) => Promise<T>,
  ): Promise<T> {
    await this._ensureTable(this._dialect.history, this._dialect.historyCount);
    return migrateLock.hold(
      (held) => {
        const session = this._session(this._db);
        return work({
          applied: () => session.applied(),
          apply: async (step) => {
            // Another process may hold the lock by now: no step runs without it.
            await held.check();
            return session.apply(step);
          },
        });
      },
      { connection: `${this.tech}/${this.name}` },
    );
  }

  /** Creates the history; on a database without `IF NOT EXISTS`, one created meanwhile is fine. */
  private async _ensureHistory(): Promise<void> {
    await this._ensureTable(this._dialect.history, this._dialect.historyCount);
  }

  /**
   * Creates a table; with a count, only when it is missing, and one created meanwhile by another
   * process is fine (Oracle has no `IF NOT EXISTS`; on Spanner two schema changes at once may fail).
   */
  private async _ensureTable(history: string, historyCount: string | undefined): Promise<void> {
    if (historyCount === undefined) {
      await this._db.execute(history);
      return;
    }
    const exists = async (): Promise<boolean> =>
      Number(lowered((await this._db.execute(historyCount)).rows[0] ?? {})['n']) > 0;
    // Firebird answers a schema change made at the same time by another transaction (the other
    // run's create, not committed yet, or other DDL) with an update conflict instead of waiting:
    // the create is tried again after a short wait.
    await retryTool.run(
      async () => {
        if (await exists()) {
          return;
        }
        try {
          await this._db.execute(history);
        } catch (e) {
          // Another process created it between the count and the create.
          if (!(await exists())) {
            throw e;
          }
        }
      },
      { times: CREATE_RETRIES, isRetryable: (e) => e instanceof SqlDeadlockError },
    );
  }

  /** Takes the lock on `executor`, where its transaction does not hold it already. */
  private async _lock(executor: SqlExecutor): Promise<void> {
    if (this._dialect.lock === undefined) {
      return;
    }
    const answer = await executor.execute(this._dialect.lock);
    if (this._dialect.isLocked !== undefined && !this._dialect.isLocked(answer.rows[0])) {
      throw new SqlTimeoutError({ connection: this.name, driver: this.tech, op: 'migrate-lock' });
    }
  }

  /**
   * Opens a transaction that takes the lock and stays open until `end`. The caller's code goes on
   * outside it, so its statements run on other connections of the pool.
   */
  private async _hold(): Promise<HeldTransaction> {
    let resolveReady!: (tx: SqlTransaction) => void;
    let rejectReady!: (e: unknown) => void;
    const ready = new Promise<SqlTransaction>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    let release!: (last: string | undefined) => void;
    const ended = new Promise<string | undefined>((resolve) => {
      release = resolve;
    });
    const running = this._db.transaction(async (tx) => {
      await this._lock(tx);
      resolveReady(tx);
      const last = await ended;
      if (last !== undefined) {
        await tx.execute(last);
      }
    });
    running.catch(rejectReady);
    const tx = await ready;
    return {
      tx,
      end: async (last) => {
        release(last);
        await running;
      },
    };
  }

  /** The history and the steps on `history` (the connection, or the transaction of the lock). */
  private _session(history: SqlExecutor, state?: RunState): MigrateSession<SqlBase> {
    const db = this._db;
    const dialect = this._dialect;
    return {
      applied: () => this._read(history),
      apply: async (step: MigrateStep<SqlBase>): Promise<number> => {
        if (step.kind === 'migration') {
          this._assertAllOrNothing();
        }
        const savepoint = dialect.savepoint;
        if (savepoint !== undefined) {
          await db.execute(savepoint.save);
        }
        try {
          const started = performance.now();
          const mark = await this._begin(step);
          await this._run(step, mark);
          const durationMs = Math.round(performance.now() - started);
          const appliedAt = new Date();
          const values = [
            step.kind,
            step.version,
            step.name,
            step.checksum ?? null,
            dialect.timeOf === undefined ? appliedAt : dialect.timeOf(appliedAt),
            durationMs,
          ];
          await history.execute(
            dialect.insert,
            dialect.bind === undefined ? values : dialect.bind(values),
          );
          if (mark !== undefined) {
            await db.execute(this._unmark(mark));
          }
          if (savepoint?.release !== undefined) {
            await db.execute(savepoint.release);
          }
          if (step.kind === 'migration') {
            state?.migrations.push(step.version);
          }
          return durationMs;
        } catch (e) {
          if (state !== undefined && step.kind === 'migration') {
            state.isMigrationFailed = true;
            if (state.migrations.length > 0 && this._isAllOrNothing()) {
              // The engine logged each of them as applied; this line says they are taken back.
              log.warn('Migrations taken back with the failed one', {
                tech: this.tech,
                connection: this.name,
                versions: [...state.migrations],
                failed: step.version,
              });
            }
          }
          if (savepoint !== undefined) {
            // A rollback that fails leaves the transaction to fail its commit; the step's error
            // says why.
            await db.execute(savepoint.rollback).catch(() => undefined);
          }
          throw e;
        }
      },
    };
  }

  /** The rows of the history, read on `executor`. */
  private async _read(executor: SqlExecutor): Promise<readonly MigrateHistoryRow[]> {
    const { rows } = await executor.execute(`SELECT kind, version, name, checksum FROM ${TABLE}`);
    return rows
      .filter((r) => !String(lowered(r)['kind']).trim().endsWith(OPEN))
      .map((r) => {
        const row = lowered(r);
        const checksum = row['checksum'];
        return {
          kind: String(row['kind']) as MigrateKind,
          version: Number(row['version']),
          name: String(row['name']),
          checksum: typeof checksum === 'string' ? checksum.trim() : null,
        };
      });
  }

  /**
   * Marks a step of several statements as begun, on a database that commits each of them on its own:
   * a row of the history of the kind `<kind>-open`, deleted once the step is recorded. A mark that is
   * there already is of a run that was cut short, and says why the step may fail now.
   */
  private async _begin(step: MigrateStep<SqlBase>): Promise<OpenStep | undefined> {
    const dialect = this._dialect;
    const statements = step.text === undefined ? [] : sqlSplitter.split(step.text, this.tech);
    if (dialect.isTransactional || step.run !== undefined || statements.length < 2) {
      return undefined;
    }
    const kind = `${step.kind}${OPEN}`;
    const { version } = step;
    const { rows } = await this._db.execute(
      `SELECT version FROM ${TABLE} WHERE kind = '${kind}' AND version = ${String(version)}`,
    );
    const isAgain = rows.length > 0;
    if (isAgain) {
      log.warn('a step of several statements was cut short before; it runs again from its start', {
        connection: this.name,
        driver: this.tech,
        kind: step.kind,
        version,
        name: step.name,
        hint: 'This database commits each schema statement on its own, so the first statements of the step may be applied already and fail now as existing.',
        fix: HALF_FIX,
      });
    } else {
      const at = new Date();
      const values = [
        kind,
        version,
        step.name,
        step.checksum ?? null,
        dialect.timeOf === undefined ? at : dialect.timeOf(at),
        0,
      ];
      await this._db.execute(
        dialect.insert,
        dialect.bind === undefined ? values : dialect.bind(values),
      );
    }
    return { kind, version, isAgain };
  }

  /** The statement that deletes the mark of a step; its kind and version are the code's own. */
  private _unmark(mark: OpenStep): string {
    return `DELETE FROM ${TABLE} WHERE kind = '${mark.kind}' AND version = ${String(mark.version)}`;
  }

  /**
   * Runs the statements of a SQL step one by one, or the work of a step in code. A failure says
   * which statement it was and, on a database without transactional DDL, that those before it stay.
   */
  private async _run(step: MigrateStep<SqlBase>, mark: OpenStep | undefined): Promise<void> {
    if (step.run !== undefined) {
      await step.run(this._db);
      return;
    }
    const text = step.text ?? '';
    const statements = sqlSplitter.split(text, this.tech);
    let searchFrom = 0;
    for (const [index, statement] of statements.entries()) {
      const at = text.indexOf(statement, searchFrom);
      searchFrom = at < 0 ? searchFrom : at + statement.length;
      try {
        await this._db.execute(statement);
      } catch (e) {
        // TypeORM prints the statement that failed (nvl-1046); this line names it by its number
        // and its line in the file, with its literals masked: a migration may hold a password.
        log.error('a statement of a step failed', {
          connection: this.name,
          driver: this.tech,
          kind: step.kind,
          version: step.version,
          name: step.name,
          origin: step.origin,
          statement: index + 1,
          statements: statements.length,
          line: at < 0 ? undefined : text.slice(0, at).split('\n').length,
          text: sqlSplitter.mask(statement, this.tech),
        });
        if (mark !== undefined && index === 0 && !mark.isAgain) {
          // Nothing of the step is applied: it is as if it never began.
          await this._db.execute(this._unmark(mark)).catch(() => undefined);
        } else if (mark !== undefined) {
          log.error('a step stopped halfway; its statements before the failed one stay applied', {
            connection: this.name,
            driver: this.tech,
            kind: step.kind,
            version: mark.version,
            name: step.name,
            statement: index + 1,
            statements: statements.length,
            hint: 'This database commits each schema statement on its own, so the next run starts the step again and its first statement fails as existing.',
            fix: HALF_FIX,
          });
        }
        throw e;
      }
    }
  }
}
