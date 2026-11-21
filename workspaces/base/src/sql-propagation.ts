// leyyo-define:literal
const ITEMS = [
  'required',
  'requires-new',
  'supports',
  'mandatory',
  'never',
  'not-supported',
] as const;
/**
 * How `@Transactional` treats an open transaction of its connection (Spring's propagation):
 * `required` joins it or opens one; `requires-new` opens its own, the caller's waits; `supports`
 * joins it or runs without one; `mandatory` needs one; `never` refuses one; `not-supported` runs
 * outside it.
 */
export type SqlPropagation = (typeof ITEMS)[number];
/** Every `SqlPropagation`. */
export const SqlPropagationItems: readonly [SqlPropagation, ...SqlPropagation[]] = ITEMS;
