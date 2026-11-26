// The shared tests (they need Vitest); `@leyyo/sql/testing` loads without it, so a script or
// an example can take its memory drivers and helpers next to those of other packages.
export { sqlSuite, type SqlSuiteDialect, type SqlSuiteTarget } from './suite.ts';
