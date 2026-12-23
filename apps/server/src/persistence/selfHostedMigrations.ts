import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import pushDevicesSchema from "./PushDevicesSchema.ts";

/**
 * Self-hosted builds once recorded PushDevices as migration 35, which left every later id one
 * above upstream's. This gives those databases upstream's ids back, so upstream migrations merge
 * unchanged.
 */
const adoptUpstreamMigrationIds = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return;
  const offset = yield* sql`
    SELECT 1 FROM effect_sql_migrations WHERE migration_id = 35 AND name = 'PushDevices'
  `;
  if (offset.length === 0) return;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = 35 AND name = 'PushDevices'`;
      // Negative ids first: shifting in place could meet the next row's primary key.
      yield* sql`UPDATE effect_sql_migrations SET migration_id = -migration_id WHERE migration_id > 35`;
      yield* sql`UPDATE effect_sql_migrations SET migration_id = -migration_id - 1 WHERE migration_id < 0`;
    }),
  );
  yield* Effect.log("Self-hosted migration ids now match upstream's.");
});

/** Runs before upstream's migrations. The push table lives outside upstream's numbered history. */
export const prepareSelfHostedMigrations = Effect.fn("prepareSelfHostedMigrations")(function* () {
  yield* adoptUpstreamMigrationIds;
  yield* pushDevicesSchema;
});
