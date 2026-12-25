/** A cheap look first: every statement passes here, also one of megabytes. */
const MENTIONS_LIMIT = /statement_timeout/i;
/** How much of a statement is read: one that sets a limit is short. */
const HEAD_LENGTH = 300;
/** A statement that sets the limit, up to its value. */
const SETS_LIMIT = /^set\s+(?:(local|session)\s+)?"?statement_timeout"?\s*(?:=|to\b)/i;
/** The function that sets it: what stands before the quote of its first argument. */
const CALL = /set_config\(\s*$/i;
/** How far before that quote the function may stand. */
const CALL_LENGTH = 40;
const LIMIT_NAME = /'statement_timeout'/iy;
/** The value of the function and whether it is local, right behind the name. */
const CONFIGURED = /^\s*,\s*'([^']*)'\s*,\s*(true|false)\s*\)/i;
/** A value with its unit; one that cannot be read lifts the limit. */
const VALUE = /^(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?$/;
/** A comment behind the value. */
const TRAILING_COMMENT = /(?:--|\/\*).*$/s;
/** It goes back to the setting of the connection. */
const RESETS_LIMIT = /^(?:reset\s+(?:"?statement_timeout"?|all)|discard\s+all)\b/i;
const SAVEPOINT = /^savepoint\s+(\S+)/i;
const RELEASES_SAVEPOINT = /^release\s+(?:savepoint\s+)?(\S+)/i;
const GOES_BACK = /rollback/i;
const BACK_TO_SAVEPOINT = /^rollback\s+(?:(?:work|transaction)\s+)?to\s+(?:savepoint\s+)?(\S+)/i;
/** What needs no look between two statements. */
const PLAIN = /[^'"$;/\-\s]+|\s+/y;
/** The start of a dollar quote. */
const DOLLAR_TAG = /\$(?:[A-Za-z_]\w*)?\$/y;
/** The units of PostgreSQL's time settings, in milliseconds. */
const UNITS: Readonly<Record<string, number>> = {
  us: 0.001,
  ms: 1,
  s: 1_000,
  min: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** What holds on a client, in milliseconds; `Infinity`: no limit; `undefined`: the connection's. */
interface Limits {
  readonly session?: number | undefined;
  readonly local?: number | undefined;
}

/** A statement of a text. */
interface Statement {
  readonly text: string;
  /** Where `set_config('statement_timeout'` ends in it, outside quotes. */
  readonly calls: readonly number[];
}

interface ClientLimits {
  now: Limits;
  /** What held for the session when the transaction began: a rollback brings it back. */
  before: Limits;
  /** What held at each savepoint of the running transaction, the last one at the end. */
  savepoints: { readonly name: string; readonly limits: Limits }[];
}

/**
 * The `statement_timeout` that statements set on a client (`SET LOCAL statement_timeout = 0` before
 * a long index build): the driver's own wait for a silent server follows it, so it never ends a
 * statement the server was told to let run. In doubt the limit counts as lifted for the running
 * transaction: a wait too long only delays the news of a lost server, one too short ends healthy
 * work.
 * Not seen: a setting whose name is bound too (`set_config($1, $2, true)`) and a comment inside
 * `SET ... LOCAL`; the connection's limit holds then.
 */
export interface SessionLimits {
  /** Remembers what holds for the session, for a rollback. */
  beginTransaction(client: object): void;
  /** Whether a text of several statements sets the limit for those behind it. */
  isLiftedIn(sql: string): boolean;
  /** Reads what a text that ran changes. */
  note(client: object, sql: string): void;
  /** Forgets what holds only for the transaction that ended; a rollback undoes the session's too. */
  endTransaction(client: object, isCommitted: boolean): void;
  /** The limit set on the client, in milliseconds; `undefined`: that of the connection. */
  of(client: object): number | undefined;
}

class SessionLimitsImpl implements SessionLimits {
  private readonly _limits = new WeakMap<object, ClientLimits>();

  beginTransaction(client: object): void {
    const limits = this._of(client);
    limits.now = { session: limits.now.session };
    limits.before = limits.now;
    limits.savepoints = [];
  }

  isLiftedIn(sql: string): boolean {
    if (!MENTIONS_LIMIT.test(sql) && !GOES_BACK.test(sql)) {
      return false;
    }
    const statements = this._statementsOf(sql);
    return (
      statements.length > 1 &&
      statements.some(
        ({ text, calls }) =>
          calls.length > 0 || SETS_LIMIT.test(text) || BACK_TO_SAVEPOINT.test(text),
      )
    );
  }

  note(client: object, sql: string): void {
    // A long text that never names the limit is no `SAVEPOINT` or `RESET` either.
    if (sql.length <= HEAD_LENGTH || MENTIONS_LIMIT.test(sql) || GOES_BACK.test(sql)) {
      for (const statement of this._statementsOf(sql)) {
        this._noteOne(this._of(client), statement);
      }
    }
  }

  endTransaction(client: object, isCommitted: boolean): void {
    const limits = this._of(client);
    limits.now = { session: (isCommitted ? limits.now : limits.before).session };
    limits.savepoints = [];
  }

  of(client: object): number | undefined {
    const now = this._limits.get(client)?.now;
    return now?.local ?? now?.session;
  }

  private _of(client: object): ClientLimits {
    let limits = this._limits.get(client);
    if (limits === undefined) {
      limits = { now: {}, before: {}, savepoints: [] };
      this._limits.set(client, limits);
    }
    return limits;
  }

  private _noteOne(limits: ClientLimits, { text, calls }: Statement): void {
    const head = text.slice(0, HEAD_LENGTH);
    const savepoint = SAVEPOINT.exec(head)?.[1];
    if (savepoint !== undefined) {
      limits.savepoints.push({ name: savepoint.toLowerCase(), limits: limits.now });
      return;
    }
    const back = BACK_TO_SAVEPOINT.exec(head)?.[1]?.toLowerCase();
    if (back !== undefined) {
      const at = limits.savepoints.findLastIndex((i) => i.name === back);
      limits.now = limits.savepoints[at]?.limits ?? { ...limits.now, local: Infinity };
      limits.savepoints.length = at + 1;
      return;
    }
    const released = RELEASES_SAVEPOINT.exec(head)?.[1]?.toLowerCase();
    if (released !== undefined) {
      const at = limits.savepoints.findLastIndex((i) => i.name === released);
      if (at !== -1) {
        limits.savepoints.length = at;
      }
      return;
    }
    if (RESETS_LIMIT.test(head)) {
      limits.now = {};
      return;
    }
    const set = SETS_LIMIT.exec(head);
    if (set !== null) {
      const value = head.slice(set[0].length);
      this._keep(limits, set[1]?.toLowerCase() === 'local', this._valueOf(value));
      return;
    }
    for (const start of calls) {
      const known = CONFIGURED.exec(text.slice(start, start + HEAD_LENGTH));
      this._keep(limits, known?.[2]?.toLowerCase() !== 'false', this._valueOf(known?.[1]));
    }
  }

  /** Keeps a limit; one that cannot be read lifts it for the running transaction only. */
  private _keep(
    limits: ClientLimits,
    isLocal: boolean,
    limit: number | 'default' | undefined,
  ): void {
    const { session } = limits.now;
    if (limit === undefined) {
      limits.now = { session, local: Infinity };
      return;
    }
    const ms = limit === 'default' ? undefined : limit;
    // One for the session replaces a local one of the same transaction too.
    limits.now = isLocal ? { session, local: ms } : { session: ms };
  }

  /**
   * The statements of a text, each without the blanks and comments before it: split at the `;`
   * outside quotes and comments. One pass over the text, never a pattern with a repeat inside a
   * repeat: values are in the text when the caller writes them there.
   */
  private _statementsOf(sql: string): Statement[] {
    const statements: Statement[] = [];
    let calls: number[] = [];
    let start: number | undefined;
    let at = 0;
    while (at < sql.length) {
      const char = sql.charAt(at);
      if (char === ';') {
        if (start !== undefined) {
          statements.push({ text: sql.slice(start, at), calls });
          start = undefined;
          calls = [];
        }
        at += 1;
        continue;
      }
      const end = this._endOfComment(sql, at);
      if (end !== undefined) {
        at = end;
        continue;
      }
      if (start === undefined && char.trim() !== '') {
        start = at;
      }
      const next = this._endOfPart(sql, at);
      if (start !== undefined && char === "'" && this._isLimitCall(sql, at)) {
        calls.push(next - start);
      }
      at = next;
    }
    if (start !== undefined) {
      statements.push({ text: sql.slice(start), calls });
    }
    return statements;
  }

  /** Whether the quote at `at` is the first argument of `set_config('statement_timeout', ...)`. */
  private _isLimitCall(sql: string, at: number): boolean {
    LIMIT_NAME.lastIndex = at;
    return LIMIT_NAME.test(sql) && CALL.test(sql.slice(Math.max(0, at - CALL_LENGTH), at));
  }

  /** The end of the comment that begins at `at`; block comments nest in PostgreSQL. */
  private _endOfComment(sql: string, at: number): number | undefined {
    if (sql.startsWith('--', at)) {
      const end = sql.indexOf('\n', at);
      return end === -1 ? sql.length : end + 1;
    }
    if (!sql.startsWith('/*', at)) {
      return undefined;
    }
    let depth = 1;
    let next = at + 2;
    while (next < sql.length && depth > 0) {
      if (sql.startsWith('/*', next)) {
        depth += 1;
        next += 2;
      } else if (sql.startsWith('*/', next)) {
        depth -= 1;
        next += 2;
      } else {
        next += 1;
      }
    }
    return next;
  }

  /** The end of the quote, the blanks or the words that begin at `at`. */
  private _endOfPart(sql: string, at: number): number {
    const char = sql.charAt(at);
    if (char === "'" || char === '"') {
      // `E'...'` escapes with a backslash; a doubled quote is just two quotes side by side.
      const hasEscapes = char === "'" && /(?:^|\W)e$/i.test(sql.slice(Math.max(0, at - 2), at));
      let next = at + 1;
      while (next < sql.length) {
        if (sql.charAt(next) === char) {
          // Doubled in an `E` string it goes on: the next part would not know of its escapes.
          if (!hasEscapes || sql.charAt(next + 1) !== char) {
            break;
          }
          next += 2;
        } else {
          next += hasEscapes && sql.charAt(next) === '\\' ? 2 : 1;
        }
      }
      return next + 1;
    }
    if (char === '$' && !/\w/.test(sql.charAt(at - 1))) {
      DOLLAR_TAG.lastIndex = at;
      const tag = DOLLAR_TAG.exec(sql)?.[0];
      if (tag !== undefined) {
        const end = sql.indexOf(tag, at + tag.length);
        return end === -1 ? sql.length : end + tag.length;
      }
    }
    PLAIN.lastIndex = at;
    return at + (PLAIN.exec(sql)?.[0].length ?? 1);
  }

  /** The time a value sets: none (`Infinity`) for `0`, `undefined` for one that cannot be read. */
  private _valueOf(text: string | undefined): number | 'default' | undefined {
    const plain = (text ?? '').replace(TRAILING_COMMENT, '').replaceAll("'", '').trim();
    if (plain.toLowerCase() === 'default') {
      return 'default';
    }
    const value = VALUE.exec(plain);
    if (value === null) {
      return undefined;
    }
    const ms = Math.ceil(Number(value[1]) * (UNITS[value[2] ?? 'ms'] ?? 1));
    return ms === 0 ? Infinity : ms;
  }
}

/** The limits set on the clients of the pools. */
export const sessionLimits: SessionLimits = new SessionLimitsImpl();
