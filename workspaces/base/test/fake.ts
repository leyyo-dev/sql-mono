import { Config, Field } from '@leyyo/core';
import {
  SqlBase,
  SqlConstraintError,
  SqlRaisedError,
  SqlSetup,
  SqlUnavailableError,
  type SqlErrorClass,
  type SqlFileOptions,
  type SqlParams,
  type SqlResult,
  type SqlSettings,
} from '@leyyo/sql';

/** A fake native client: what was run, and what the next call gives or throws. */
export interface FakeClient {
  readonly calls: { sql: string; params?: SqlParams }[];
  next?: SqlResult<unknown> | Error | undefined;
  isClosed: boolean;
}

/** An error of the fake library, with the kind the fake maps it by. */
export class FakeLibraryError extends Error {
  readonly kind: 'constraint' | 'raised' | 'unavailable' | 'other';
  readonly constraint: string | undefined;

  constructor(
    kind: 'constraint' | 'raised' | 'unavailable' | 'other',
    message = '',
    constraint?: string,
  ) {
    super(message);
    this.kind = kind;
    this.constraint = constraint;
  }
}

/** The FQN of `FakeConfig`. */
export const FAKE_CONFIG = 'sql.test.FakeConfig';

/** The config of the fake driver, `SQLT_FAKE_*`. */
@Config(FAKE_CONFIG, { prefix: 'SQLT_FAKE', onDemand: true })
export class FakeConfig implements SqlFileOptions {
  @Field('text') file!: string;
  @Field('boolean | undefined') isReadOnly: boolean | undefined;
}

/** Another config, which the fake driver refuses. */
@Config('sql.test.OtherConfig', { prefix: 'SQLT_OTHER', onDemand: true })
export class OtherConfig implements SqlFileOptions {
  @Field('text') file!: string;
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

  protected open(options: SqlFileOptions): Promise<FakeClient> {
    if (this.failOpen !== undefined) {
      return Promise.reject(this.failOpen);
    }
    this.opened = options;
    return Promise.resolve({ calls: [], isClosed: false });
  }

  protected shut(native: FakeClient): Promise<void> {
    native.isClosed = true;
    return Promise.resolve();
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

  protected errorClassOf(e: unknown): SqlErrorClass | undefined {
    if (!(e instanceof FakeLibraryError)) {
      return undefined;
    }
    return e.kind === 'constraint'
      ? SqlConstraintError
      : e.kind === 'raised'
        ? SqlRaisedError
        : e.kind === 'unavailable'
          ? SqlUnavailableError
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
