import { DeveloperError, logger } from '@leyyo/core';
import type { MigrateStep, SqlMigrateKind } from './steps.ts';

/**
 * A step in the history of a data source.
 * @internal
 */
export interface MigrateHistoryRow {
  readonly kind: SqlMigrateKind;
  readonly version: number;
  readonly name: string;
  /** The checksum of a SQL step; `null` for a step in code. */
  readonly checksum: string | null;
}

/**
 * What the engine does on one data source while it holds the lock: what its own kind of store
 * says about the history, and how it runs a step there. Internal: the SQL connections give one
 * (`SqlMigrateTarget`); other areas (document, wide column, graph) will give theirs when the
 * engine moves to a shared package.
 * @internal
 */
export interface MigrateSession<D> {
  /** The steps in the history, of every kind. */
  applied(): Promise<readonly MigrateHistoryRow[]>;
  /**
   * Runs a step in its transaction, where the store has one, and records it in the history in
   * the same transaction; a failing step leaves no record.
   * @returns How long the step ran, in milliseconds.
   */
  apply(step: MigrateStep<D>): Promise<number>;
}

/**
 * A data source the engine runs steps on.
 * @internal
 */
export interface MigrateTarget<D> {
  /** The area of the source, for the logs (`sql`). */
  readonly area: string;
  /** The type of the source (`postgres`). */
  readonly tech: string;
  /** The name of the source (`main`). */
  readonly name: string;
  /**
   * Holds the lock of the source across processes while `work` runs, with the history created
   * when it is missing. A process that waits for the lock gets it after the holder released it,
   * and then reads the history the holder wrote. The steps applied before `work` failed stay
   * applied and recorded.
   */
  locked<T>(work: (session: MigrateSession<D>) => Promise<T>): Promise<T>;
}

/** A step the run applied. */
export interface SqlMigrateApplied {
  readonly version: number;
  readonly name: string;
  readonly durationMs: number;
}

/** What one run did on one connection. */
export interface SqlMigrateReport {
  /** The connection (`main`). */
  readonly connection: string;
  /** Its type (`postgres`). */
  readonly tech: string;
  readonly kind: SqlMigrateKind;
  /** The steps applied by this run, in order; empty when everything was applied before. */
  readonly applied: readonly SqlMigrateApplied[];
}

/**
 * The engine of migrations and seeds, apart from the kind of data source: it merges and orders the
 * steps, checks them against the history, applies the pending ones under the source's lock and
 * picks the sources a task names.
 * @internal
 */
export interface MigrateEngine {
  /**
   * The steps of files and of code in one order, by version.
   * @throws {DeveloperError} `leyyo.sql.migrate.duplicate-version` for a version given twice.
   */
  merge<D>(
    target: { readonly tech: string; readonly name: string },
    kind: SqlMigrateKind,
    steps: readonly MigrateStep<D>[],
  ): MigrateStep<D>[];
  /**
   * Applies the steps the history lacks, in order, under the source's lock; a step in the
   * history that no longer exists is logged as a warning.
   * @throws {DeveloperError} `leyyo.sql.migrate.changed-checksum` for a SQL step whose text changed
   * after it was applied; nothing is applied then.
   */
  run<D>(
    target: MigrateTarget<D>,
    kind: SqlMigrateKind,
    steps: readonly MigrateStep<D>[],
  ): Promise<SqlMigrateReport>;
  /**
   * The sources a task names with its arguments, `--<tech> [name]` repeated: the source `name`
   * (`main` without it) of type `tech`; without arguments, `undefined` (every source with steps).
   * @throws {DeveloperError} `leyyo.sql.migrate.invalid-args` for arguments of another form,
   * `leyyo.sql.migrate.unknown-connection` for a source that is not attached.
   */
  select<T extends { readonly tech: string; readonly name: string }>(
    attached: readonly T[],
    args: readonly string[],
    task: string,
  ): T[] | undefined;
}

class MigrateEngineImpl implements MigrateEngine {
  merge<D>(
    target: { readonly tech: string; readonly name: string },
    kind: SqlMigrateKind,
    steps: readonly MigrateStep<D>[],
  ): MigrateStep<D>[] {
    const byVersion = new Map<number, MigrateStep<D>>();
    for (const step of steps) {
      const other = byVersion.get(step.version);
      if (other !== undefined) {
        throw new DeveloperError(
          'leyyo.sql.migrate.duplicate-version',
          `The ${kind} version ${String(step.version)} of ${target.tech}/${target.name} is given twice`,
          {
            kind,
            tech: target.tech,
            connection: target.name,
            version: step.version,
            origins: [other.origin, step.origin],
            hint: 'The steps of a connection run in one order, by version, SQL files and steps in code alike.',
            fix: 'Give one of them the next free version.',
          },
        );
      }
      byVersion.set(step.version, step);
    }
    return [...byVersion.values()].sort((a, b) => a.version - b.version);
  }

  async run<D>(
    target: MigrateTarget<D>,
    kind: SqlMigrateKind,
    steps: readonly MigrateStep<D>[],
  ): Promise<SqlMigrateReport> {
    const log = logger.named('leyyo.sql.migrate.SqlMigrate');
    const fields = { area: target.area, tech: target.tech, connection: target.name, kind };
    const applied: SqlMigrateApplied[] = [];
    await target.locked(async (session) => {
      const history = new Map(
        (await session.applied()).filter((r) => r.kind === kind).map((r) => [r.version, r]),
      );
      for (const step of steps) {
        const recorded = history.get(step.version)?.checksum ?? null;
        if (recorded !== null && step.checksum !== undefined && recorded !== step.checksum) {
          throw new DeveloperError(
            'leyyo.sql.migrate.changed-checksum',
            `The ${kind} ${String(step.version)} (${step.name}) of ${target.tech}/${target.name} changed after it was applied`,
            {
              ...fields,
              version: step.version,
              origin: step.origin,
              hint: 'An applied step never runs again, so a change to its file would never reach the database.',
              fix: 'Put the file back as it was and write the change as a new step with the next version.',
            },
          );
        }
      }
      const versions = new Set(steps.map((s) => s.version));
      for (const row of history.values()) {
        if (!versions.has(row.version)) {
          log.warn('An applied step no longer exists', {
            ...fields,
            version: row.version,
            name: row.name,
          });
        }
      }
      for (const step of steps) {
        if (history.has(step.version)) {
          continue;
        }
        const durationMs = await session.apply(step);
        applied.push({ version: step.version, name: step.name, durationMs });
        log.info('Step applied', { ...fields, version: step.version, name: step.name, durationMs });
      }
    });
    return { connection: target.name, tech: target.tech, kind, applied };
  }

  select<T extends { readonly tech: string; readonly name: string }>(
    attached: readonly T[],
    args: readonly string[],
    task: string,
  ): T[] | undefined {
    if (args.length === 0) {
      return undefined;
    }
    const known = attached.map((t) => `${t.tech}/${t.name}`);
    const selected: T[] = [];
    let index = 0;
    while (index < args.length) {
      const flag = args[index] ?? '';
      if (!/^--[a-z][a-z0-9-]*$/.test(flag)) {
        throw new DeveloperError(
          'leyyo.sql.migrate.invalid-args',
          `Invalid arguments of ${task}: ${args.join(' ')}`,
          {
            task,
            args: [...args],
            hint: 'The arguments name connections by their type and name: --<tech> [name], the name `main` when it is left out.',
            fix: `Run ${task} --postgres, ${task} --mysql reports, or ${task} alone for every connection.`,
          },
        );
      }
      const tech = flag.slice(2);
      const following = args[index + 1];
      const name = following === undefined || following.startsWith('--') ? 'main' : following;
      index += name === following ? 2 : 1;
      const target = attached.find((t) => t.tech === tech && t.name === name);
      if (target === undefined) {
        throw new DeveloperError(
          'leyyo.sql.migrate.unknown-connection',
          `No ${tech} connection ${name} is attached`,
          {
            task,
            tech,
            connection: name,
            attached: known,
            hint: 'A task runs on the attached connections only.',
            fix: `Name one of ${known.join(', ') || 'nothing (no connection is attached)'}, or attach the connection.`,
          },
        );
      }
      if (!selected.includes(target)) {
        selected.push(target);
      }
    }
    return selected;
  }
}

/** @internal */
export const migrateEngine: MigrateEngine = new MigrateEngineImpl();
