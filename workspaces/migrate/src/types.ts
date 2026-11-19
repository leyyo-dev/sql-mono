import type {
  MigrationSpec as AreaMigrationSpec,
  Migrations as AreaMigrations,
  SeedSpec as AreaSeedSpec,
  Seeds as AreaSeeds,
} from '@leyyo/migrate';
import type { SqlBase } from '@leyyo/sql';

/** A migration of a SQL connection written in code: `migrations.define({ ... })`. */
export type MigrationSpec = AreaMigrationSpec<SqlBase>;
/** A seed of a SQL connection written in code: `seeds.define({ ... })`. */
export type SeedSpec = AreaSeedSpec<SqlBase>;
/** The migrations of the SQL connections written in code. */
export type Migrations = AreaMigrations<SqlBase>;
/** The seeds of the SQL connections written in code. */
export type Seeds = AreaSeeds<SqlBase>;
