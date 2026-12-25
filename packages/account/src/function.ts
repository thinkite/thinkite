// The Neon Function entry point: the default export's `fetch` serves
// every request. Run locally with `bun run dev` (`neon dev`), which
// loads `.env.local`; nothing here needs a Neon account.

import { attachDatabasePool, waitUntil } from "@neon/functions";
import { readConfig } from "./config.ts";
import { createService } from "./service.ts";

// `waitUntil` lets the verification email finish after the response has
// been sent; away from Neon it does nothing and the email is simply not
// waited for.
const { app, pool } = createService(readConfig(process.env), {
  background: waitUntil,
});

// A module-scope pool outlives requests; this keeps an idle connection
// that Postgres drops from taking the process down with it.
attachDatabasePool(pool);

export default app;
