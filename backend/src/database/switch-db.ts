import { spawnSync } from "node:child_process";
import path from "node:path";
import { Prisma, PrismaClient } from "@prisma/client";
import { DbPair, DbSlot, getSlotPair, normalizeSlot, otherSlot } from "./db-select";

// Copies every table from the active Neon database to the idle one, then (optionally) flips ACTIVE_DB on Render
// and triggers a redeploy.
//
// Flags:  --dry      only check connections and compare row counts, change nothing
//         --no-flip  copy the data but do not change ACTIVE_DB
//         --force    allow copying even when the idle database holds more users than the active one
//
// Needs DATABASE_URL_A/B and DIRECT_URL_A/B. To flip automatically it also needs RENDER_API_KEY and RENDER_SERVICE_ID;
// it then reads ACTIVE_DB from Render itself (otherwise from the ACTIVE_DB environment variable, default A).

const args = new Set(process.argv.slice(2));
const DRY = args.has("--dry");
const NO_FLIP = args.has("--no-flip");
const FORCE = args.has("--force");

const RENDER_API = "https://api.render.com/v1";
const BATCH = 500;

const log = (message: string) => console.log(`[switch] ${message}`);

const fail = (message: string): never => {
  console.error(`[switch] ERROR: ${message}`);
  process.exit(1);
};

const renderHeaders = () => ({
  Authorization: `Bearer ${process.env.RENDER_API_KEY}`,
  Accept: "application/json",
  "Content-Type": "application/json"
});

const hasRender = () => Boolean(process.env.RENDER_API_KEY?.trim() && process.env.RENDER_SERVICE_ID?.trim());

const readActiveFromRender = async (): Promise<string | undefined> => {
  const response = await fetch(`${RENDER_API}/services/${process.env.RENDER_SERVICE_ID}/env-vars?limit=100`, {
    headers: renderHeaders()
  });
  if (!response.ok) fail(`Render API refused reading env vars (HTTP ${response.status}). Check RENDER_API_KEY and RENDER_SERVICE_ID.`);
  const rows = (await response.json()) as Array<{ envVar?: { key?: string; value?: string }; key?: string; value?: string }>;
  const row = rows.map((item) => item.envVar ?? item).find((item) => item.key === "ACTIVE_DB");
  return row?.value;
};

const flipOnRender = async (next: DbSlot) => {
  const put = await fetch(`${RENDER_API}/services/${process.env.RENDER_SERVICE_ID}/env-vars/ACTIVE_DB`, {
    method: "PUT",
    headers: renderHeaders(),
    body: JSON.stringify({ value: next })
  });
  if (!put.ok) fail(`Render refused changing ACTIVE_DB (HTTP ${put.status}). The data is copied; set ACTIVE_DB=${next} on Render by hand.`);

  const deploy = await fetch(`${RENDER_API}/services/${process.env.RENDER_SERVICE_ID}/deploys`, {
    method: "POST",
    headers: renderHeaders(),
    body: JSON.stringify({ clearCache: "do_not_clear" })
  });
  if (!deploy.ok) fail(`ACTIVE_DB is now ${next} but the redeploy request failed (HTTP ${deploy.status}). Press Manual Deploy on Render.`);
};

const makeClient = (pair: DbPair) => new PrismaClient({ datasources: { db: { url: pair.databaseUrl } }, log: ["error"] });

const lowerFirst = (value: string) => value.charAt(0).toLowerCase() + value.slice(1);

// Models in an order where parents come before the rows that reference them.
const orderedModels = () => {
  const models = Prisma.dmmf.datamodel.models;
  const names = new Set(models.map((model) => model.name));
  const deps = new Map<string, Set<string>>();
  for (const model of models) {
    const set = new Set<string>();
    for (const field of model.fields) {
      if (field.relationFromFields && field.relationFromFields.length > 0 && names.has(field.type) && field.type !== model.name) {
        set.add(field.type);
      }
    }
    deps.set(model.name, set);
  }
  const result: string[] = [];
  const done = new Set<string>();
  while (result.length < models.length) {
    let progressed = false;
    for (const model of models) {
      if (done.has(model.name)) continue;
      if ([...(deps.get(model.name) ?? [])].every((dep) => done.has(dep))) {
        result.push(model.name);
        done.add(model.name);
        progressed = true;
      }
    }
    if (!progressed) fail("Could not order tables (circular relations).");
  }
  return result;
};

const delegate = (client: PrismaClient, model: string) => (client as unknown as Record<string, any>)[lowerFirst(model)];

const jsonFieldNames = (model: string) =>
  Prisma.dmmf.datamodel.models.find((item) => item.name === model)!.fields.filter((field) => field.type === "Json").map((field) => field.name);

const idFieldName = (model: string) =>
  Prisma.dmmf.datamodel.models.find((item) => item.name === model)!.fields.find((field) => field.isId)?.name;

const prepareRow = (row: Record<string, unknown>, jsonFields: string[]) => {
  const copy: Record<string, unknown> = { ...row };
  for (const name of jsonFields) {
    if (copy[name] === null) copy[name] = Prisma.DbNull;
  }
  return copy;
};

const counts = async (client: PrismaClient, models: string[]) => {
  const result: Record<string, number> = {};
  for (const model of models) result[model] = await delegate(client, model).count();
  return result;
};

const ping = async (label: string, client: PrismaClient) => {
  try {
    await client.$queryRaw`SELECT 1`;
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n").filter(Boolean).pop() : String(error);
    fail(`${label} database is not reachable (${reason}). If it is a Neon free account, it may still be over its monthly compute limit.`);
  }
};

const migrateTarget = (target: DbPair) => {
  const schema = path.resolve(__dirname, "../../../database/prisma/schema.prisma");
  const result = spawnSync("npx", ["prisma", "migrate", "deploy", "--schema", schema], {
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: target.databaseUrl, DIRECT_URL: target.directUrl }
  });
  if (result.status !== 0) fail("prisma migrate deploy failed on the idle database.");
};

const copyAll = async (source: PrismaClient, target: PrismaClient, models: string[]) => {
  const copiedCounts: Record<string, number> = {};
  for (const model of [...models].reverse()) {
    await delegate(target, model).deleteMany({});
  }

  for (const model of models) {
    const from = delegate(source, model);
    const to = delegate(target, model);
    const jsonFields = jsonFieldNames(model);
    const idField = idFieldName(model);
    let copied = 0;

    if (!idField) {
      const rows = (await from.findMany()) as Array<Record<string, unknown>>;
      for (let i = 0; i < rows.length; i += BATCH) {
        await to.createMany({ data: rows.slice(i, i + BATCH).map((row) => prepareRow(row, jsonFields)) });
      }
      copied = rows.length;
    } else {
      let cursor: unknown;
      for (;;) {
        const rows = (await from.findMany({
          take: BATCH,
          orderBy: { [idField]: "asc" },
          ...(cursor ? { cursor: { [idField]: cursor }, skip: 1 } : {})
        })) as Array<Record<string, unknown>>;
        if (!rows.length) break;
        await to.createMany({ data: rows.map((row) => prepareRow(row, jsonFields)) });
        copied += rows.length;
        cursor = rows[rows.length - 1]![idField];
        if (rows.length < BATCH) break;
      }
    }
    copiedCounts[model] = copied;
    log(`copied ${model}: ${copied}`);
  }
  return copiedCounts;
};

const main = async () => {
  const pairA = getSlotPair("A");
  const pairB = getSlotPair("B");
  if (!pairA || !pairB) fail("Set DATABASE_URL_A, DIRECT_URL_A, DATABASE_URL_B and DIRECT_URL_B first.");

  const activeValue = hasRender() ? await readActiveFromRender() : process.env.ACTIVE_DB;
  const activeSlot = normalizeSlot(activeValue);
  const targetSlot = otherSlot(activeSlot);
  const pairs = { A: pairA!, B: pairB! };
  const sourcePair = pairs[activeSlot];
  const targetPair = pairs[targetSlot];

  log(`active database is ${activeSlot}, idle database is ${targetSlot}${DRY ? " (dry run)" : ""}`);

  const source = makeClient(sourcePair);
  const target = makeClient(targetPair);

  try {
    await ping("Active", source);
    await ping("Idle", target);

    if (!DRY) migrateTarget(targetPair);

    const models = orderedModels();
    const sourceCounts = await counts(source, models);
    let targetCounts: Record<string, number> = {};
    try {
      targetCounts = await counts(target, models);
    } catch {
      log("idle database has no tables yet (fine for a first run)");
    }

    log(`users: active ${sourceCounts.User ?? 0}, idle ${targetCounts.User ?? 0}`);

    if ((sourceCounts.User ?? 0) === 0 && !FORCE) {
      fail("The active database has 0 users. Refusing to overwrite the idle database. Check ACTIVE_DB (use --force only if this is really intended).");
    }
    if ((targetCounts.User ?? 0) > (sourceCounts.User ?? 0) && !FORCE) {
      fail(`The idle database has MORE users (${targetCounts.User}) than the active one (${sourceCounts.User}). It may be the newer one, so ACTIVE_DB may be wrong. Nothing was changed. Use --force only if you are sure.`);
    }

    if (DRY) {
      log("dry run finished, nothing was changed");
      return;
    }

    const copiedCounts = await copyAll(source, target, models);

    // The live backend keeps writing while the copy runs (for example price history), so the table size read before
    // the copy can differ from what was copied. The check that matters: the idle database holds exactly what was read.
    const after = await counts(target, models);
    const mismatches = models.filter((model) => after[model] !== copiedCounts[model]);
    if (mismatches.length) {
      fail(`Row counts in the idle database differ from what was copied for: ${mismatches.map((model) => `${model} (copied ${copiedCounts[model]}, stored ${after[model]})`).join(", ")}. ACTIVE_DB was NOT changed. Run it again.`);
    }
    const drifted = models.filter((model) => copiedCounts[model] !== sourceCounts[model]);
    if (drifted.length) {
      log(`note: the live database changed during the copy for: ${drifted.map((model) => `${model} (${sourceCounts[model]} -> ${copiedCounts[model]})`).join(", ")}`);
    }
    log("every table in the idle database matches what was copied");

    if (NO_FLIP) {
      log(`copy finished. ACTIVE_DB left as ${activeSlot} (--no-flip)`);
      return;
    }

    if (!hasRender()) {
      log(`copy finished. Now set ACTIVE_DB=${targetSlot} in Render and redeploy by hand (RENDER_API_KEY / RENDER_SERVICE_ID are not set).`);
      return;
    }

    await flipOnRender(targetSlot);
    log(`ACTIVE_DB is now ${targetSlot} and a redeploy was requested`);
  } finally {
    await source.$disconnect();
    await target.$disconnect();
  }
};

main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
