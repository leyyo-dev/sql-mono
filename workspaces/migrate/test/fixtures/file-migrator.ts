// A process that migrates one SQLite file which others migrate at the same time (sql-t467): it says
// `ready`, runs `sqlMigrate.migrate()` on `go`, and reports the steps it applied or its error.
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '@leyyo/core';
import { migrations, sqlMigrate } from '@leyyo/sql-migrate';
import { SqlSqlite } from '@leyyo/sql-sqlite';

/** What a migrating process did. */
export interface MigratorReport {
  /** The versions this process applied. */
  readonly applied: readonly number[];
  /** The name of the error that ended the run. */
  readonly error?: string;
}

const [file = '', steps = '1', stepMs = '0'] = process.argv.slice(2);
config.load({ sources: [] });
const db = SqlSqlite.create().configure({ file }).attach();
for (let version = 1; version <= Number(steps); version += 1) {
  migrations.define({
    connection: 'main',
    version,
    name: `step-${String(version)}`,
    up: async (d) => {
      await d.execute(`CREATE TABLE step_${String(version)} (pid INTEGER NOT NULL)`);
      // The lock is held across an await, so the other processes really meet it.
      await sleep(Number(stepMs));
      await d.execute(`INSERT INTO step_${String(version)} (pid) VALUES (?)`, [process.pid]);
    },
  });
}
await db.connect();
process.once('message', () => {
  void (async () => {
    let report: MigratorReport;
    try {
      const [run] = await sqlMigrate.migrate();
      report = { applied: run?.applied.map((a) => a.version) ?? [] };
    } catch (e) {
      report = { applied: [], error: e instanceof Error ? e.name : String(e) };
    }
    await db.close();
    process.send?.(report, () => {
      process.disconnect?.();
    });
  })();
});
process.send?.('ready');
