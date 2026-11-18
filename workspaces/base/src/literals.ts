// The literals of the package get their FQNs here (the literal files hold only their
// lists): their texts are under these FQNs, and they are `literal` stereotypes.
import { defineLiteral } from '@leyyo/core';
import { SqlIsolationItems } from './sql-isolation.ts';
import { SqlPropagationItems } from './sql-propagation.ts';

defineLiteral(SqlIsolationItems, 'leyyo.sql.SqlIsolation');
defineLiteral(SqlPropagationItems, 'leyyo.sql.SqlPropagation');
