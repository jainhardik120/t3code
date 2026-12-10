import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import { migrationManifest, runMigrations } from "./Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("self-hosted migrations", (it) => {
  it.effect("renumbers a database whose ids sit one above upstream's, keeping its devices", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 76 });
      yield* sql`UPDATE effect_sql_migrations SET migration_id = -migration_id WHERE migration_id >= 35`;
      yield* sql`UPDATE effect_sql_migrations SET migration_id = -migration_id + 1 WHERE migration_id < 0`;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (35, 'PushDevices')`;
      yield* sql`
        INSERT INTO push_devices
          (device_id, session_id, platform, token, preferences, created_at, updated_at)
        VALUES ('phone', 's', 'android', 't', '{}', '', '')
      `;

      yield* runMigrations();

      const recorded = yield* sql<{ readonly id: number; readonly name: string }>`
        SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        recorded.map((row) => [row.id, row.name]),
        migrationManifest.map(([id, name]) => [id, name]),
      );
      const devices = yield* sql`SELECT device_id FROM push_devices`;
      assert.lengthOf(devices, 1);
    }),
  );
});
