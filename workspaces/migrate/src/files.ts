import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DeveloperError, packageAssets } from '@leyyo/core';
import type { MigrateStep, SqlMigrateKind } from './steps.ts';

const FILE_NAMES: Readonly<Record<SqlMigrateKind, RegExp>> = {
  migration: /^V(\d+)__(.+)\.sql$/,
  seed: /^S(\d+)__(.+)\.sql$/,
};

/**
 * The SQL steps in the application's assets: `migrations/{tech}/{connection}/V{version}__{name}.sql`
 * and `seeds/{tech}/{connection}/{environment}/S{version}__{name}.sql`. The application's asset
 * folder comes from `packageAssets.appDir` of `@leyyo/core`; its `read` takes only JSON, so the
 * folder is listed here.
 * @internal
 */
export interface StepFiles {
  /**
   * The steps of a kind in a folder of the assets (`migrations/postgres/main`), by file name; a
   * missing folder has none. Files that do not end in `.sql` are skipped.
   * @throws {DeveloperError} `leyyo.sql.migrate.invalid-file` for a `.sql` file whose name has
   * not the form of its kind.
   */
  read<D>(kind: SqlMigrateKind, connection: string, parts: readonly string[]): MigrateStep<D>[];
  /**
   * The SHA-256 of a SQL text in hex, with line ends read as `\n`, so a checkout that turns them
   * into `\r\n` keeps the checksum.
   * @see FIPS 180-4
   */
  checksum(sql: string): string;
}

class StepFilesImpl implements StepFiles {
  read<D>(kind: SqlMigrateKind, connection: string, parts: readonly string[]): MigrateStep<D>[] {
    const dir = join(packageAssets.appDir, kind === 'migration' ? 'migrations' : 'seeds', ...parts);
    if (!existsSync(dir)) {
      return [];
    }
    const steps: MigrateStep<D>[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.sql')) {
        continue;
      }
      const path = join(dir, entry.name);
      const match = FILE_NAMES[kind].exec(entry.name);
      if (match === null) {
        const prefix = kind === 'migration' ? 'V' : 'S';
        throw new DeveloperError(
          'leyyo.sql.migrate.invalid-file',
          `The ${kind} file ${entry.name} has not the form ${prefix}{version}__{name}.sql`,
          {
            path,
            hint: `The version and the name of a ${kind} come from its file name.`,
            fix: `Rename it to ${prefix}001__what_it_does.sql, with the next free version.`,
          },
        );
      }
      const sql = readFileSync(path, 'utf8');
      steps.push({
        kind,
        connection,
        version: Number(match[1]),
        name: match[2] ?? '',
        origin: path,
        sql,
        checksum: this.checksum(sql),
      });
    }
    return steps;
  }

  checksum(sql: string): string {
    return createHash('sha256').update(sql.replace(/\r\n/g, '\n')).digest('hex');
  }
}

/** @internal */
export const stepFiles: StepFiles = new StepFilesImpl();
