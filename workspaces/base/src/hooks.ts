import { HookSet, type SourceHook } from '@leyyo/core';

/**
 * The hook of the SQL connections (`docs/hooks.md` of leyyo/common-mono): told when a connection
 * opens (`opened`) and closes (`closed`). Attached with `sqls.hook(...)`.
 */
export type SqlHook = SourceHook;

/** The hooks attached with `sqls.hook(...)`; the base sends them its events. Not exported. */
export const sqlHooks = new HookSet<SqlHook>('sql', '@leyyo/sql');
