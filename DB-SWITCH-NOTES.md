# Two Neon accounts, switched every ~15 days

Render variables (Environment tab):

| Variable | Value |
| --- | --- |
| `ACTIVE_DB` | `A` or `B` - the database the backend uses |
| `DATABASE_URL_A`, `DIRECT_URL_A` | pooled / direct URLs of the first Neon account |
| `DATABASE_URL_B`, `DIRECT_URL_B` | pooled / direct URLs of the second Neon account |

The backend start command (`backend/src/database/launcher.ts`) copies the active pair into `DATABASE_URL` / `DIRECT_URL`
before migrations, seed and server start. If no `_A` / `_B` variables exist, the old `DATABASE_URL` / `DIRECT_URL` are used.

Switching (`backend/src/database/switch-db.ts`): checks both databases, runs migrations on the idle one, copies every table
from the active one, verifies the row counts, then sets `ACTIVE_DB` on Render and requests a redeploy.

- Dry run (changes nothing): `npm run db:switch -w backend -- --dry`
- Copy only: `npm run db:switch -w backend -- --no-flip`
- Full switch: `npm run db:switch -w backend`

GitHub Action `.github/workflows/db-switch.yml` runs the full switch on the 1st and 16th of each month (and manually).
Repository secrets needed: `DATABASE_URL_A`, `DIRECT_URL_A`, `DATABASE_URL_B`, `DIRECT_URL_B`, `RENDER_API_KEY`, `RENDER_SERVICE_ID`.

Safety: the script refuses to copy when the active database has 0 users, or when the idle one has more users than the active one.
Radar notifications are no longer polled every 10 seconds; they are delivered right after each scan (plus one retry timer when a send fails),
so the Neon database can go to sleep between scans.
