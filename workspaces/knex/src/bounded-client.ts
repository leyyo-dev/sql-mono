import { createRequire } from 'node:module';
import type { SqlBase } from '@leyyo/sql';
import type { Knex } from 'knex';

/** What knex hands a client to run: a compiled statement and the options of its query. */
interface KnexQueryObject {
  readonly sql: string;
  options?: Readonly<Record<string, unknown>>;
}

/** A connection of mysql2 as knex holds it; `__knex__disposed` makes knex destroy it on release. */
interface KnexMysqlConnection {
  __knex__disposed?: unknown;
  readonly threadId?: number;
  destroy(): void;
}

/** `killQuery` of a MySQL connection (`SqlMysql` and the drivers built on it). */
interface MysqlKiller {
  killQuery(threadId: number): Promise<void>;
}

/** A connection of oracledb as knex holds it. */
interface KnexOracleConnection {
  callTimeout?: number;
}

/** The members of a knex client this file overrides. */
interface KnexClient {
  acquireConnection(): Promise<object>;
  releaseConnection(connection: object): Promise<void>;
  _query(connection: object, obj: KnexQueryObject): Promise<KnexQueryObject>;
  _stream(
    connection: object,
    obj: KnexQueryObject,
    stream: object,
    options: unknown,
  ): Promise<void>;
}

/** A client class of knex's dialects. */
type KnexClientClass = new (config: Knex.Config) => KnexClient;

/** The code of mysql2 for a statement that ran past its own `timeout`. */
const STATEMENT_TIMEOUT = 'PROTOCOL_SEQUENCE_TIMEOUT';

// The dialects of knex have no exports map, so their modules are required by path, when used.
const requireDialect = createRequire(import.meta.url);

/**
 * The client knex runs on a SQL connection's pool, with the time limits of the connection
 * (`dsr.10.3`): a knex on mysql2 waits for a connection of the pool at most
 * `pool.acquireTimeoutMs` (mysql2's pool would queue it forever) and gives every statement
 * `statementTimeoutMs` (mysql2's `timeout`; a connection whose statement timed out is destroyed,
 * since the statement still runs on it, and the statement is stopped with `killQuery` of the
 * MySQL connection); a knex on oracledb gives each connection
 * `statementTimeoutMs` as its `callTimeout`. Another client, or a class, is given back as it is;
 * the class keeps the client's name in knex's config.
 */
export function boundedClientOf(
  client: string | typeof Knex.Client,
  database: SqlBase,
): string | typeof Knex.Client {
  if (client === 'mysql2') {
    return mysqlClientOf(database);
  }
  if (client === 'oracledb') {
    return oracleClientOf(database);
  }
  return client;
}

/** The mysql2 client of knex, bounded by the limits of `database`. */
function mysqlClientOf(database: SqlBase): typeof Knex.Client {
  const Mysql2Client = requireDialect('knex/lib/dialects/mysql2') as KnexClientClass;
  const limits = database.$leyyo;
  const statementMs = limits.statementTimeoutMs();
  const killer = database as Partial<MysqlKiller>;
  class SqlKnexMysqlClient extends Mysql2Client {
    constructor(config: Knex.Config) {
      super({ ...config, client: 'mysql2' });
    }

    override acquireConnection(): Promise<object> {
      return limits.acquire(super.acquireConnection(), (connection) => {
        void this.releaseConnection(connection);
      });
    }

    override async _query(connection: object, obj: KnexQueryObject): Promise<KnexQueryObject> {
      if (statementMs > 0) {
        // `.options({ timeout })` of a query wins.
        obj.options = { timeout: statementMs, ...obj.options };
      }
      try {
        return await super._query(connection, obj);
      } catch (e) {
        if (typeof e === 'object' && e !== null && 'code' in e && e.code === STATEMENT_TIMEOUT) {
          // mysql2 only rejects: the statement still runs and every later command of the
          // connection (the next query, a ROLLBACK) would wait behind it. Ended here, the later
          // commands fail at once; knex destroys it again when it gives it back. The statement
          // itself is stopped on the server, without waiting for it.
          const held = connection as KnexMysqlConnection;
          const threadId = held.threadId;
          held.__knex__disposed = e;
          held.destroy();
          if (threadId !== undefined && typeof killer.killQuery === 'function') {
            void killer.killQuery(threadId);
          }
        }
        throw e;
      }
    }
  }
  return SqlKnexMysqlClient as unknown as typeof Knex.Client;
}

/** The oracledb client of knex, its connections bounded by the statement limit of `database`. */
function oracleClientOf(database: SqlBase): typeof Knex.Client {
  const OracleClient = requireDialect('knex/lib/dialects/oracledb') as KnexClientClass;
  const statementMs = database.$leyyo.statementTimeoutMs();
  class SqlKnexOracleClient extends OracleClient {
    constructor(config: Knex.Config) {
      super({ ...config, client: 'oracledb' });
    }

    override async acquireConnection(): Promise<object> {
      const connection = await super.acquireConnection();
      if (statementMs > 0) {
        // Every round trip of the connection, as `SqlOracle` sets it on its own connections.
        (connection as KnexOracleConnection).callTimeout = statementMs;
      }
      return connection;
    }

    /**
     * Streams with options always, rows as objects as its queries give them: knex passes
     * `undefined` for a `.stream()` without options, which oracledb 6 refuses at once (`NJS-005`,
     * `queryStream` asserts an object). Knex throws that in its promise after the connection was
     * acquired and never emits it on the stream, so the stream never ended and kept its
     * connection (sql-313, `[sql-t123]`). Its queries ask for objects (`OUT_FORMAT_OBJECT`), its
     * streams did not; `outFormat` of the stream's options still wins.
     */
    override _stream(
      connection: object,
      obj: KnexQueryObject,
      stream: object,
      options: unknown,
    ): Promise<void> {
      const { driver } = this as unknown as { driver: { OUT_FORMAT_OBJECT: number } };
      const given = typeof options === 'object' && options !== null ? options : {};
      return super._stream(connection, obj, stream, {
        outFormat: driver.OUT_FORMAT_OBJECT,
        ...given,
      });
    }
  }
  return SqlKnexOracleClient as unknown as typeof Knex.Client;
}
