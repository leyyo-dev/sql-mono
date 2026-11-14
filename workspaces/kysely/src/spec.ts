import { DeveloperError } from '@leyyo/core';
import type { SqlLayerSpec } from '@leyyo/sql';

/** The names and the developer errors of the Kysely instances; the base builds the texts. */
export const KYSELY_SPEC: SqlLayerSpec = {
  label: 'kysely',
  noun: 'Kysely instance',
  className: 'SqlKysely',
  poolName: 'kyselies',
  registryName: 'sqlKyselyTypes',
  owner: '@leyyo/sql-kysely',
  errors: {
    /**
     *
     */
    notFound: (m, p) => new DeveloperError('leyyo.sql.kysely.not-found', m, p),
    /**
     *
     */
    duplicateName: (m, p) => new DeveloperError('leyyo.sql.kysely.duplicate-name', m, p),
    /**
     *
     */
    duplicateType: (m, p) => new DeveloperError('leyyo.sql.kysely.duplicate-type', m, p),
    /**
     *
     */
    unknownType: (m, p) => new DeveloperError('leyyo.sql.kysely.unknown-type', m, p),
    /**
     *
     */
    repeatedOption: (m, p) => new DeveloperError('leyyo.sql.kysely.repeated-option', m, p),
    /**
     *
     */
    attached: (m, p) => new DeveloperError('leyyo.sql.kysely.attached', m, p),
    /**
     *
     */
    missingOptions: (m, p) => new DeveloperError('leyyo.sql.kysely.missing-options', m, p),
    /**
     *
     */
    notResolved: (m, p) => new DeveloperError('leyyo.sql.kysely.not-resolved', m, p),
    /**
     *
     */
    missingDriver: (m, p) => new DeveloperError('leyyo.sql.kysely.missing-driver', m, p),
  },
};
