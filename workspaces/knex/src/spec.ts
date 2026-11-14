import { DeveloperError } from '@leyyo/core';
import type { SqlLayerSpec } from '@leyyo/sql';

/** The names and the developer errors of the knexes; the base builds the texts. */
export const KNEX_SPEC: SqlLayerSpec = {
  label: 'knex',
  noun: 'knex',
  className: 'SqlKnex',
  poolName: 'knexes',
  registryName: 'sqlKnexTypes',
  owner: '@leyyo/sql-knex',
  errors: {
    /**
     *
     */
    notFound: (m, p) => new DeveloperError('leyyo.sql.knex.not-found', m, p),
    /**
     *
     */
    duplicateName: (m, p) => new DeveloperError('leyyo.sql.knex.duplicate-name', m, p),
    /**
     *
     */
    duplicateType: (m, p) => new DeveloperError('leyyo.sql.knex.duplicate-type', m, p),
    /**
     *
     */
    unknownType: (m, p) => new DeveloperError('leyyo.sql.knex.unknown-type', m, p),
    /**
     *
     */
    repeatedOption: (m, p) => new DeveloperError('leyyo.sql.knex.repeated-option', m, p),
    /**
     *
     */
    attached: (m, p) => new DeveloperError('leyyo.sql.knex.attached', m, p),
    /**
     *
     */
    missingOptions: (m, p) => new DeveloperError('leyyo.sql.knex.missing-options', m, p),
    /**
     *
     */
    notResolved: (m, p) => new DeveloperError('leyyo.sql.knex.not-resolved', m, p),
    /**
     *
     */
    missingDriver: (m, p) => new DeveloperError('leyyo.sql.knex.missing-driver', m, p),
  },
};
