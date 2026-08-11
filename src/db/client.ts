import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import type { DB } from './schema.generated.ts';

// Keep int8 as a string. Platform ids are exactly the values that lose precision.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => v);

export type Db = Kysely<DB>;

export function makeDb(connectionString: string, max = 10): Db {
  return new Kysely<DB>({
    dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString, max }) }),
  });
}
