// samet-define:literal
const ITEMS = ['read-uncommitted', 'read-committed', 'repeatable-read', 'serializable'] as const;
/** The isolation level of a transaction, as the SQL standard names it. */
export type SqlIsolation = (typeof ITEMS)[number];
/** Every `SqlIsolation`. */
export const SqlIsolationItems: readonly [SqlIsolation, ...SqlIsolation[]] = ITEMS;
