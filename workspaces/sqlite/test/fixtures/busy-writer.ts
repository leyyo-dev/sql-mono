// A process that writes one file which others write too (sql-t465): it opens the file, says `ready`,
// and on `go` inserts `rounds` rows one by one; its report tells the errors and the longest wait.
// With `count` as the fourth argument each round reads the counter and writes it back raised, in one
// transaction (sql-t466).
import { setTimeout as sleep } from 'node:timers/promises';
import { SqlTimeoutError } from '@leyyo/sql';
import { SqlSqlite } from '@leyyo/sql-sqlite';

/** What a writer did. */
export interface BusyReport {
  readonly written: number;
  /** Statements that failed with `SqlTimeoutError` ("database is locked"). */
  readonly locked: number;
  readonly longestMs: number;
}

const [file = '', rounds = '1', busyTimeoutMs = '', work = 'insert'] = process.argv.slice(2);
const db = SqlSqlite.create()
  .configure({ file, ...(busyTimeoutMs === '' ? {} : { busyTimeoutMs: Number(busyTimeoutMs) }) })
  .attach();

/** One round: an insert, or a transaction that reads before it writes. */
async function round(): Promise<void> {
  if (work !== 'count') {
    await db.execute('INSERT INTO jobs (pid) VALUES (?)', [process.pid]);
    return;
  }
  await db.transaction(async (tx) => {
    const { rows } = await tx.execute<{ n: number }>('SELECT n FROM counter');
    // The other processes run between the read and the write.
    await sleep(2);
    await tx.execute('UPDATE counter SET n = ?', [(rows[0]?.n ?? 0) + 1]);
  });
}

await db.connect();
process.once('message', () => {
  void (async () => {
    let written = 0;
    let locked = 0;
    let longestMs = 0;
    process.send?.('trying');
    for (let index = 0; index < Number(rounds); index += 1) {
      const startedAt = performance.now();
      try {
        await round();
        written += 1;
      } catch (e) {
        if (!(e instanceof SqlTimeoutError)) {
          throw e;
        }
        locked += 1;
      }
      longestMs = Math.max(longestMs, performance.now() - startedAt);
    }
    await db.close();
    const report: BusyReport = { written, locked, longestMs };
    process.send?.(report, () => {
      process.disconnect?.();
    });
  })();
});
process.send?.('ready');
