import {
  SqlConstraintError,
  SqlDatabase,
  SqlRaisedError,
  SqlSetup,
  type SqlErrorClass,
  type SqlFileOptions,
  type SqlParams,
  type SqlResult,
} from '@leyyo/sql';

/** A fake native client: what was run, and what the next call gives or throws. */
export interface FakeClient {
  readonly calls: { sql: string; params?: SqlParams }[];
  next?: SqlResult<unknown> | Error | undefined;
  isClosed: boolean;
}

/** An error of the fake library, with the kind the fake maps it by. */
export class FakeLibraryError extends Error {
  readonly kind: 'constraint' | 'raised' | 'other';
  readonly constraint: string | undefined;

  constructor(kind: 'constraint' | 'raised' | 'other', message = '', constraint?: string) {
    super(message);
    this.kind = kind;
    this.constraint = constraint;
  }
}

/** A SQL driver over the fake client, for the tests of the base. */
export class FakeDatabase extends SqlDatabase<FakeClient> {
  /** When set, `open` fails with it. */
  failOpen: Error | undefined;

  static create(name?: string): SqlSetup<FakeDatabase, SqlFileOptions> {
    return new SqlSetup<FakeDatabase, SqlFileOptions>(name, (_o, n) => new FakeDatabase(n));
  }

  protected constructor(name: string | undefined) {
    super('fake', name);
  }

  protected open(): Promise<FakeClient> {
    if (this.failOpen !== undefined) {
      return Promise.reject(this.failOpen);
    }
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
        : undefined;
  }
}

/** Another driver class, for the class checks of the pool. */
export class OtherDatabase extends FakeDatabase {
  static override create(name?: string): SqlSetup<FakeDatabase, SqlFileOptions> {
    return new SqlSetup<FakeDatabase, SqlFileOptions>(name, (_o, n) => new OtherDatabase(n));
  }
}
