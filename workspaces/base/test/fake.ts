import { Config, Field } from '@leyyo/core';
import {
  SqlAuthenticationError,
  SqlBase,
  SqlDuplicateError,
  SqlIntegrityError,
  SqlDeadlockError,
  SqlRaisedError,
  SqlSetup,
  SqlTimeoutError,
  SqlUnavailableError,
  type SqlErrorClass,
  type SqlFileOptions,
  type SqlNativeTransaction,
  type SqlParams,
  type SqlTransactionOptions,
  type SqlResult,
  type SqlSettings,
} from '@leyyo/sql';

/** A fake native client: what was run, and what the next call gives or throws. */
export interface FakeClient {
  readonly calls: { sql: string; params?: SqlParams }[];
  next?: SqlResult<unknown> | Error | undefined;
  isClosed: boolean;
}

/** The kinds of error the fake library throws; the fake driver maps them. */
export type FakeKind =
  'duplicate' | 'integrity' | 'raised' | 'unavailable' | 'deadlock' | 'auth' | 'timeout' | 'other';

/** An error of the fake library, with the kind the fake maps it by: a native error, like a library's. */
export type FakeLibraryError = Error & {
  readonly name: 'FakeLibraryError';
  readonly kind: FakeKind;
  readonly constraint: string | undefined;
};

/** Creates an error of the fake library. */
export function fakeLibraryError(
  kind: FakeKind,
  message = '',
  constraint?: string,
): FakeLibraryError {
  return Object.assign(new Error(message), { name: 'FakeLibraryError' as const, kind, constraint });
}

/** Whether `e` is an error of the fake library; matched by its name, like a library's class. */
function isFakeLibraryError(e: unknown): e is FakeLibraryError {
  return e instanceof Error && e.name === 'FakeLibraryError';
}

/** The FQN of `FakeConfig`. */
export const FAKE_CONFIG = 'sql.test.FakeConfig';

/** The config of the fake driver, `SQLT_FAKE_*`. */
@Config(FAKE_CONFIG, { prefix: 'SQLT_FAKE', onDemand: true })
export class FakeConfig implements SqlFileOptions {
  @Field('leyyo.core.PlainText')
  file!: string;
  @Field('boolean | undefined')
  isReadOnly: boolean | undefined;
}

/** Another config, which the fake driver refuses. */
@Config('sql.test.OtherConfig', { prefix: 'SQLT_OTHER', onDemand: true })
export class OtherConfig implements SqlFileOptions {
  @Field('leyyo.core.PlainText')
  file!: string;
}

/** The library options of the fake driver. */
export interface FakeNative {
  readonly label?: string;
}

/** The setup of the fake drivers. */
type FakeSetup = SqlSetup<FakeDatabase, SqlFileOptions, SqlFileOptions, FakeNative>;

/** A SQL driver over the fake client, for the tests of the base. */
export class FakeDatabase extends SqlBase<FakeClient, SqlFileOptions> {
  /** When set, `open` fails with it. */
  failOpen: Error | undefined;
  /** The options `open` was given. */
  opened: SqlFileOptions | undefined;
  /** What `.native(...)` gave. */
  readonly library: FakeNative | undefined;
  /** When set, a stream gives these rows one at a time, holding the client meanwhile. */
  streamed: unknown[] | undefined;
  /** The streams that hold the client now. */
  held = 0;
  /** When set, `open` waits for it before it gives the client. */
  openGate: Promise<void> | undefined;
  /** The clients `open` gave, in order. */
  readonly clients: FakeClient[] = [];
  /** The size of the pool the fake pretends to have; no pool without it. */
  poolMax: number | undefined;
  /** How long a transaction waits for its turn. */
  acquireMs = 1000;
  /** When set, a transaction gives it as its native client (`activeNative`); none without it. */
  transactionClient: object | undefined;
  /** When set, `shut` waits for it before the client counts as closed. */
  shutGate: Promise<void> | undefined;

  static create(name?: string): FakeSetup {
    return new SqlSetup<FakeDatabase, SqlFileOptions, SqlFileOptions, FakeNative>(
      name,
      (s, n, l) => new FakeDatabase(n, s, l),
      FakeConfig,
    );
  }

  protected constructor(
    name: string,
    settings: SqlSettings<SqlFileOptions, SqlFileOptions>,
    library: FakeNative | undefined,
  ) {
    super('fake', name, settings);
    this.library = library;
  }

  protected async open(options: SqlFileOptions): Promise<FakeClient> {
    if (this.failOpen !== undefined) {
      throw this.failOpen;
    }
    await this.openGate;
    this.opened = options;
    const client: FakeClient = { calls: [], isClosed: false };
    this.clients.push(client);
    return client;
  }

  protected async shut(native: FakeClient): Promise<void> {
    await this.shutGate;
    native.isClosed = true;
  }

  protected run<R>(native: FakeClient, sql: string, params?: SqlParams): Promise<SqlResult<R>> {
    native.calls.push(params === undefined ? { sql } : { sql, params });
    const next = native.next;
    native.next = undefined;
    if (next instanceof Error) {
      return Promise.reject(next);
    }
    return Promise.resolve((next ?? { rows: [], affected: 0 }) as SqlResult<R>);
  }

  /** The rows of `streamed`, counted in `held` until the stream ends; read whole without them. */
  protected override async *streamRows<R>(
    native: FakeClient,
    sql: string,
    params?: SqlParams,
  ): AsyncGenerator<R> {
    const rows = this.streamed;
    if (rows === undefined) {
      yield* super.streamRows<R>(native, sql, params);
      return;
    }
    this.held++;
    try {
      for (const row of rows) {
        yield await Promise.resolve(row as R);
      }
    } finally {
      this.held--;
    }
  }

  protected override poolMaxOf(): number | undefined {
    return this.poolMax;
  }

  protected override acquireTimeoutOf(): number {
    return this.acquireMs;
  }

  /** Writes BEGIN (with its options), COMMIT and ROLLBACK into the calls. */
  protected override begin(
    native: FakeClient,
    options: SqlTransactionOptions,
  ): Promise<SqlNativeTransaction> {
    native.calls.push({ sql: `BEGIN ${JSON.stringify(options)}` });
    return Promise.resolve({
      ...(this.transactionClient === undefined ? {} : { native: this.transactionClient }),
      run: <R>(sql: string, params?: SqlParams) => this.run<R>(native, sql, params),
      commit: () => this.run(native, 'COMMIT').then(() => undefined),
      rollback: () => {
        native.calls.push({ sql: 'ROLLBACK' });
        return Promise.resolve();
      },
    });
  }

  /** A fake error with the message `ambiguous` may have been done anyway. */
  protected override isAmbiguous(e: unknown): boolean {
    return isFakeLibraryError(e) && e.message === 'ambiguous';
  }

  protected errorClassOf(e: unknown): SqlErrorClass | undefined {
    if (!isFakeLibraryError(e)) {
      return undefined;
    }
    return e.kind === 'duplicate'
      ? SqlDuplicateError
      : e.kind === 'integrity'
        ? SqlIntegrityError
        : e.kind === 'raised'
          ? SqlRaisedError
          : e.kind === 'unavailable'
            ? SqlUnavailableError
            : e.kind === 'deadlock'
              ? SqlDeadlockError
              : e.kind === 'auth'
                ? SqlAuthenticationError
                : e.kind === 'timeout'
                  ? SqlTimeoutError
                  : undefined;
  }
}

/** Another driver class, for the class checks of the pool. */
export class OtherDatabase extends FakeDatabase {
  static override create(name?: string): FakeSetup {
    return new SqlSetup<FakeDatabase, SqlFileOptions, SqlFileOptions, FakeNative>(
      name,
      (s, n, l) => new OtherDatabase(n, s, l),
      FakeConfig,
    );
  }
}

/** A driver without a config class. */
export class BareDatabase extends FakeDatabase {
  static override create(name?: string): FakeSetup {
    return new SqlSetup<FakeDatabase, SqlFileOptions, SqlFileOptions, FakeNative>(
      name,
      (s, n, l) => new BareDatabase(n, s, l),
      undefined,
    );
  }
}
