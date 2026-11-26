// The literals of the package get their FQNs here (the literal files hold only their
// lists): their texts are under these FQNs, and they are `literal` stereotypes.
import { defineLiteral } from '@leyyo/core';
import { SqlConnectionScopeItems } from './sql-connection-scope.ts';
import { SqlIsolationItems } from './sql-isolation.ts';
import { SqlPropagationItems } from './sql-propagation.ts';

defineLiteral(SqlConnectionScopeItems, 'leyyo.sql.SqlConnectionScope');
defineLiteral(SqlIsolationItems, 'leyyo.sql.SqlIsolation');
defineLiteral(SqlPropagationItems, 'leyyo.sql.SqlPropagation');
