import { logger } from '@leyyo/core';
import type { SqlParams } from './base.ts';
import type { SqlQueryResult } from './metrics.ts';
import { FQN } from './leyyo/namespace.ts';

/** The logger of the statement lines; its level turns them on (`LOG_LEVELS_RULES`). */
const log = logger.named(FQN.of('SqlStatements'));

/** A statement that ended, as `sqlStatementLog` writes it. */
export interface SqlStatement {
  /** What ran it: `execute`, `stream` or `batch`, of the connection or of a transaction. */
  readonly op: 'execute' | 'stream' | 'batch';
  /** Whether it ran in a transaction (`transaction(...)`, `@Transactional`). */
  readonly isInTransaction: boolean;
  /** The text of the statement, as it was sent. */
  readonly sql: string;
  /** The parameters of `execute` and `stream`; masked by the logger, never by the caller. */
  readonly params?: SqlParams | undefined;
  /** The number of parameter sets of a `batch`; their values are never written. */
  readonly sets?: number;
  readonly result: SqlQueryResult;
  /** The rows given back (of a stream: read), when it ended `ok`. */
  readonly rows?: number;
  /** The rows inserted, updated or deleted, when it ended `ok`. */
  readonly affected?: number;
  /** What it failed with, when it ended `error`. */
  readonly error?: unknown;
}

/**
 * The debug line of every statement a SQL connection sends (`docs/design.md` section 14): the
 * connection, the text, the parameters, how it ended and how long it took. Lines are written only
 * while `debug` is on for the logger `leyyo.sql.SqlStatements`; otherwise nothing is built.
 */
interface SqlStatementLog {
  /** Whether a line is written; asked before the line is built. */
  readonly isOn: boolean;
  /**
   * Writes the line of one statement at `debug`, its parameters masked by the logger like every
   * field (the PII keys for named ones, the known personal data and its shapes for any).
   */
  write(database: string, tech: string, statement: SqlStatement, durationMs: number): void;
}

class SqlStatementLogImpl implements SqlStatementLog {
  get isOn(): boolean {
    return log.isEnabled('debug');
  }

  write(database: string, tech: string, statement: SqlStatement, durationMs: number): void {
    const { error, ...rest } = statement;
    log.duration('sql statement', durationMs, 'expected', {
      database,
      tech,
      ...rest,
      ...(error === undefined ? {} : { error: this._nameOf(error) }),
    });
  }

  /** The class name of what a statement failed with; never its message, which may hold values. */
  private _nameOf(error: unknown): string {
    return error instanceof Error ? error.name : typeof error;
  }
}

/** The statement lines of the SQL connections of the process. */
export const sqlStatementLog: SqlStatementLog = new SqlStatementLogImpl();
