// Creates or updates the database tables. Run with `bun run migrate`.

import { authOptions } from "../auth.ts";
import { readConfig } from "../config.ts";
import { migrate } from "../db.ts";
import { createService } from "../service.ts";

const { pool, authDeps } = createService(readConfig(process.env));
try {
  const { created } = await migrate(pool, authOptions(authDeps));
  console.log(
    created.length
      ? `created tables: ${created.join(", ")}`
      : "tables already up to date",
  );
} finally {
  await pool.end();
}
