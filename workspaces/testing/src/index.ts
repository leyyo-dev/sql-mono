// The shared tests of the sql packages. They need Vitest, so they live in this test-only
// package (a dev dependency), never in a production one.
import './leyyo/guard.ts';

export { sqlSuite, type SqlSuiteDialect, type SqlSuiteTarget } from './suite.ts';
