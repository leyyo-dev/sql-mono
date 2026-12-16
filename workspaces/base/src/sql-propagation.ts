// leyyo-define:literal
const ITEMS = [
  'required',
  'requires-new',
  'supports',
  'mandatory',
  'never',
  'not-supported',
  'nested',
] as const;
/**
 * How `@Transactional` treats an open transaction of its connection (Spring's propagation):
 * `required` joins it or opens one; `requires-new` opens its own, the caller's waits; `supports`
 * joins it or runs without one; `mandatory` needs one; `never` refuses one; `not-supported` runs
 * outside it; `nested` runs after a savepoint of it, so a throw undoes only its own statements, or
 * opens one when none is open.
 */
export type SqlPropagation = (typeof ITEMS)[number];
/** Every `SqlPropagation`. */
export const SqlPropagationItems: readonly [SqlPropagation, ...SqlPropagation[]] = ITEMS;
