import { spawnSync } from "node:child_process";
import path from "node:path";
import { resolveActiveDatabase } from "./db-select";

// Replaces "npm run db:migrate && node dist/database/seed.js && node dist/server.js".
// It points DATABASE_URL / DIRECT_URL at the active Neon account (ACTIVE_DB = A or B) before anything else runs.

const active = resolveActiveDatabase();

if (active) {
  process.env.DATABASE_URL = active.databaseUrl;
  process.env.DIRECT_URL = active.directUrl;
  console.log(`[db] using database slot ${active.slot}`);
} else {
  console.log("[db] DATABASE_URL_A/B not set, using DATABASE_URL as before");
}

const run = (command: string, args: string[]) => {
  const result = spawnSync(command, args, { stdio: "inherit", env: process.env });
  if (result.status !== 0) {
    console.error(`[db] "${command} ${args.join(" ")}" failed with status ${result.status ?? "unknown"}`);
    process.exit(result.status ?? 1);
  }
};

run("npm", ["run", "db:migrate"]);
run("node", [path.join(__dirname, "seed.js")]);

// The server reads process.env when it is imported, so it must be loaded after the variables above are set.
// eslint-disable-next-line @typescript-eslint/no-require-imports
require("../server");
