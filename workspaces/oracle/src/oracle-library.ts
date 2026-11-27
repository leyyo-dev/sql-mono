import type oracledb from 'oracledb';

/** The oracledb library. */
export type Oracledb = typeof oracledb;

/**
 * The oracledb library, loaded on its first use (when a connection opens): an application whose
 * connection never opens never loads it. One promise for every caller, so the connections that
 * open together continue in the order they asked (the ones that load Instant Client first).
 */
interface OracleLibrary {
  /** `oracledb`, loaded once. */
  load(): Promise<Oracledb>;
}

class OracleLibraryImpl implements OracleLibrary {
  private _loading: Promise<Oracledb> | undefined;

  load(): Promise<Oracledb> {
    this._loading ??= import('oracledb').then((m) => m.default);
    return this._loading;
  }
}

/** The oracledb library, loaded on its first use. */
export const oracleLibrary: OracleLibrary = new OracleLibraryImpl();
