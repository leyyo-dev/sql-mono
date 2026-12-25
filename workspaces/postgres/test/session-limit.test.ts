import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch } from '@leyyo/core/testing';
import { sqls } from '@leyyo/sql';
import { SqlPostgres } from '@leyyo/sql-postgres';

interface Tx {
  run(sql: string, params?: readonly unknown[]): Promise<unknown>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

afterEach(() => {
  sqls.$testReset();
});

describe('a session that sets its own statement_timeout', () => {
  test('[sql-t491] the wait for a silent server follows it until the transaction ends', async () => {
    const db = SqlPostgres.create('migrated')
      .configure({ host: 'localhost', database: 'd', user: 'u', password: 'p' })
      .attach() as unknown as { begin(pool: object, options: object): Promise<Tx> };
    const waits: unknown[] = [];
    let hasCommits = false;
    const client = {
      query: (sql: string | { text: string; query_timeout?: number }) => {
        const text = typeof sql === 'string' ? sql : sql.text;
        if (text.startsWith('CREATE') || (hasCommits && text === 'COMMIT')) {
          waits.push(typeof sql === 'string' ? undefined : sql.query_timeout);
        }
        return Promise.resolve({ rows: [], rowCount: 0, command: '' });
      },
      release: () => undefined,
    };
    const pool = { connect: () => Promise.resolve(client) };
    const waitAfter = async (...before: string[]): Promise<void> => {
      const tx = await db.begin(pool, {});
      for (const sql of before) {
        await tx.run(sql);
      }
      await tx.run('CREATE INDEX i ON t (a)');
      await tx.commit();
    };
    await waitAfter();
    await waitAfter('SET LOCAL statement_timeout = 0');
    await waitAfter();
    await waitAfter("SET LOCAL statement_timeout TO '1h'");
    // A shorter one is the server's to keep; the driver's wait never gets shorter.
    await waitAfter('SET LOCAL statement_timeout = 500');
    await waitAfter("SELECT set_config('statement_timeout', '0', true)");
    await waitAfter('SET LOCAL statement_timeout = 0', 'SET LOCAL statement_timeout TO DEFAULT');
    testMatch.same(waits, [
      undefined,
      2_147_483_647,
      undefined,
      3_610_000,
      undefined,
      2_147_483_647,
      undefined,
    ]);
    // Statements that only name it set nothing; several in one text run without the wait.
    waits.length = 0;
    await waitAfter("ALTER ROLE web SET statement_timeout = '0'");
    await waitAfter('UPDATE tenants SET statement_timeout = 0');
    await waitAfter('-- a long build\nSET LOCAL statement_timeout = 0;');
    await waitAfter('SET LOCAL statement_timeout = 0; SELECT 1');
    await waitAfter();
    testMatch.same(waits, [undefined, undefined, 2_147_483_647, 2_147_483_647, undefined]);
    // Without LOCAL it stays on the connection, as on the server.
    waits.length = 0;
    await waitAfter('SET statement_timeout = 0');
    await waitAfter();
    await waitAfter('RESET statement_timeout');
    assert.deepEqual(waits, [2_147_483_647, 2_147_483_647, undefined]);
    // A value the driver cannot read, and a text of several statements for the session.
    const none = 2_147_483_647;
    waits.length = 0;
    await waitAfter("SELECT set_config('statement_timeout', $1, true)");
    await waitAfter("SELECT set_config('statement_timeout', '0', true) AS x");
    await waitAfter('SET LOCAL statement_timeout = current');
    await waitAfter();
    await waitAfter('SET statement_timeout = 0; SET lock_timeout = 0;');
    await waitAfter();
    await waitAfter('RESET ALL');
    testMatch.same(waits, [none, none, none, undefined, none, none, undefined]);
    // Back at a savepoint what held there holds again.
    waits.length = 0;
    await waitAfter(
      'SET LOCAL statement_timeout = 0',
      'SAVEPOINT a',
      "SET LOCAL statement_timeout = '5s'",
      'ROLLBACK TO SAVEPOINT a',
    );
    // A rolled back SET of the session is undone, as on the server.
    await waitAfter('SET statement_timeout = 0');
    const tx = await db.begin(pool, {});
    await tx.run("SET statement_timeout = '5s'");
    await tx.rollback();
    await waitAfter();
    // COMMIT waits as long: deferred constraints are checked there.
    hasCommits = true;
    await waitAfter();
    hasCommits = false;
    await waitAfter('RESET ALL');
    testMatch.same(waits, [none, none, none, none, none, undefined]);
    // A statement of a text counts in its order; one inside a quote or a comment never.
    waits.length = 0;
    await waitAfter('RESET ALL; SET statement_timeout = 0; SET lock_timeout = 0;');
    await waitAfter('SET statement_timeout = 0; SELECT 1; RESET statement_timeout;');
    await waitAfter("INSERT INTO notes VALUES ('it''s; set statement_timeout = 0; then')");
    await waitAfter("INSERT INTO notes VALUES (E'a\\'; set statement_timeout = 0; --')");
    await waitAfter('DO $x$ BEGIN; SET statement_timeout = 0; END $x$');
    await waitAfter("UPDATE tenants SET statement_timeout = 5 WHERE note = 'a;b'");
    await waitAfter('/* a /* b */ c */ SET LOCAL "statement_timeout" = 0');
    await waitAfter("SELECT set_config('statement_timeout', current_setting('app.limit'), true)");
    await waitAfter();
    testMatch.same(waits, [
      none,
      ...Array.from({ length: 5 }, () => undefined),
      none,
      none,
      undefined,
    ]);
    // The `E` of a keyword starts no escape; a released savepoint no longer counts.
    waits.length = 0;
    await waitAfter("SELECT 1 WHERE a LIKE'a\\'; SET LOCAL statement_timeout = 0");
    await waitAfter(
      'SET LOCAL statement_timeout = 0',
      'SAVEPOINT a',
      "SET LOCAL statement_timeout = '5s'",
      'SAVEPOINT a',
      'RELEASE SAVEPOINT a',
      'ROLLBACK TO a',
    );
    testMatch.same(waits, [none, none]);
    // Doubt never outlives the transaction; what stands in a quote sets nothing.
    for (const sql of [
      "SET statement_timeout = '30s' -- half a minute",
      "SET statement_timeout = '1.5min'",
      "SELECT set_config('statement_timeout', $1, true), set_config('search_path', 'a', false)",
      "CREATE FUNCTION f() AS $$ SELECT set_config('statement_timeout', '0', false) $$",
      "SELECT E'a''\\'; SET statement_timeout = 0; SELECT \\''",
      'SET statement_timeout = whatever',
    ]) {
      await waitAfter(sql);
      waits.length = 0;
      await waitAfter();
      testMatch.same(waits, [undefined], sql);
      await waitAfter('RESET ALL');
    }
    waits.length = 0;
    await waitAfter("SELECT set_config('statement_timeout', '0', false)");
    await waitAfter();
    await waitAfter('RESET ALL');
    // Back at the savepoint within one text: it runs without the wait.
    await waitAfter(
      'SET LOCAL statement_timeout = 0',
      'SAVEPOINT a',
      `/* ${'x'.repeat(400)} */ ROLLBACK TO a`,
    );
    testMatch.same(waits, [none, none, undefined, none]);
    // What a savepoint undid is not kept by the commit.
    waits.length = 0;
    await waitAfter('SET statement_timeout = 0');
    await waitAfter('SAVEPOINT a', "SET statement_timeout = '5s'", 'ROLLBACK TO SAVEPOINT a');
    await waitAfter();
    await waitAfter('RESET ALL');
    await waitAfter('SAVEPOINT a', 'SET statement_timeout = 0', 'ROLLBACK TO SAVEPOINT a');
    await waitAfter();
    testMatch.same(waits, [none, none, none, undefined, undefined, undefined]);
    // Blanks before a statement cost nothing (exponential: 26 blanks took a second).
    const indentedAt = performance.now();
    await waitAfter(`${'\n    '.repeat(200)}SELECT id FROM t`);
    await waitAfter(`${'\n    '.repeat(200)}SELECT 'statement_timeout'`);
    assert.ok(performance.now() - indentedAt < 200);
    for (const part of ["'", '"', '$', '$a', '/*', '*/', '--', ';', ' ', 'set ', "E'\\"]) {
      const at = performance.now();
      await waitAfter(`statement_timeout ${part.repeat(200_000)}`);
      assert.ok(performance.now() - at < 500, part);
    }
    // A large text costs one look, not one per word (quadratic: seconds).
    const large = `INSERT INTO t VALUES ('${'please set the statement_timeout '.repeat(60_000)}')`;
    const startedAt = performance.now();
    await waitAfter(large);
    assert.ok(performance.now() - startedAt < 500);
  });
});
