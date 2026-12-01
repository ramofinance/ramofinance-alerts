export type DbSlot = "A" | "B";

export type DbPair = {
  slot: DbSlot;
  databaseUrl: string;
  directUrl: string;
};

const clean = (value: string | undefined) => (value && value.trim() ? value.trim() : undefined);

export const normalizeSlot = (value: string | undefined): DbSlot => (clean(value)?.toUpperCase() === "B" ? "B" : "A");

export const otherSlot = (slot: DbSlot): DbSlot => (slot === "A" ? "B" : "A");

// Returns the URL pair stored for one slot (DATABASE_URL_A / DIRECT_URL_A, or the _B pair), or undefined when not set.
export const getSlotPair = (slot: DbSlot, source: NodeJS.ProcessEnv = process.env): DbPair | undefined => {
  const databaseUrl = clean(source[`DATABASE_URL_${slot}`]);
  if (!databaseUrl) return undefined;
  const directUrl = clean(source[`DIRECT_URL_${slot}`]) ?? databaseUrl;
  return { slot, databaseUrl, directUrl };
};

// Picks the database the backend must use right now.
// - ACTIVE_DB set to A or B: that slot must have its URL, otherwise startup stops with a clear error
//   (silently falling back to the other database could write to the wrong one).
// - ACTIVE_DB not set: slot A is used when present; if no A/B variables exist at all, the old single
//   DATABASE_URL / DIRECT_URL keep working unchanged, so deploying this code before setting the new variables is safe.
export const resolveActiveDatabase = (source: NodeJS.ProcessEnv = process.env): DbPair | undefined => {
  const explicit = clean(source.ACTIVE_DB);
  const slot = normalizeSlot(source.ACTIVE_DB);
  const pair = getSlotPair(slot, source);

  if (explicit && !pair) {
    throw new Error(`ACTIVE_DB=${explicit} but DATABASE_URL_${slot} is not set`);
  }

  return pair;
};
