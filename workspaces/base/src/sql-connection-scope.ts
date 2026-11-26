// leyyo-define:literal
const ITEMS = ['process', 'request'] as const;
/**
 * How long the client of a connection lives (`connectionScope` of the options): `process`, opened
 * at bootstrap and shared by every call until shutdown (Node.js); `request`, one per request, for a
 * runtime that forbids reusing a socket across requests (Cloudflare Workers).
 */
export type SqlConnectionScope = (typeof ITEMS)[number];
/** Every `SqlConnectionScope`. */
export const SqlConnectionScopeItems: readonly [SqlConnectionScope, ...SqlConnectionScope[]] =
  ITEMS;
