<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

# SplitSmart Project Rules

Always read `docs/CONTRACT.md` before writing or editing code. Match table names, column names, routes, and JSON fields exactly—never invent new field names.

## How Our App Is Built

- Framework: Next.js 16 (App Router, TypeScript), Tailwind CSS v4, Supabase (Postgres + Auth).
- Always build backend endpoints as explicit Route Handlers (`app/api/**/route.ts`) returning JSON so payloads can be checked in the browser's Network tab.
- Validate all incoming data on the server with `zod`.

## Modern Rules (Do NOT Use Outdated Code)

- Use `proxy.ts` (NOT `middleware.ts`) to refresh login cookies with `supabase.auth.getClaims()`.
- Always `await` dynamic Next.js values: `params`, `searchParams`, `cookies()`, and `headers()`.
- Use ONLY `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` (`sb_publishable_...`), and server-only `SUPABASE_SECRET_KEY` (`sb_secret_...`). Never use legacy `anon` or `service_role` keys.
- Never put `NEXT_PUBLIC_` on `SUPABASE_SECRET_KEY` and never import it in browser code.
- Use `createBrowserClient` in browser components and create a fresh `createServerClient` per request on the server.

## Security & Money Rules

- Turn Row Level Security (RLS) ON for every Supabase table and write real access policies so one user cannot read or edit another user's group.
- Never rely only on `proxy.ts` or layouts to protect data—always check who is logged in AND whether they belong to the group inside every API route.
- Use `getClaims()` for normal login checks, `getUser()` for sensitive actions (like payouts or email changes), and NEVER trust `getSession()` alone.
- Never store responses that contain login cookies in a shared cache.
- NEVER store or calculate money using decimals (`FLOAT`, `DOUBLE`, `REAL`, Postgres `money`, or `parseFloat`). Always store whole integers in paise (`BIGINT`, e.g., `10050` for ₹100.50) plus a 3-letter currency code (`'INR'`).
- Store percentage splits as whole basis points (`100` = 1%, `3333` = 33.33%, `10000` = 100%) and assign any leftover paise explicitly so splits always add up to the exact total.
- Never delete or silently overwrite expenses or settlements. Mark them `'reversed'` and save an audit trail.
- Handle double-clicks on write endpoints using the `Idempotency-Key` header saved in Postgres.
- Wrap balance-changing settlement writes in a database transaction with sorted `SELECT ... FOR UPDATE` row locks so simultaneous clicks cannot break balances or freeze each other.
- Supabase new tables are closed by default: in every SQL migration, run `REVOKE ALL` from `anon, authenticated`, then add explicit `GRANT` statements only for the actions each role actually needs (never grant `DELETE` or `TRUNCATE` on `expenses` or `settlements`). Also grant the needed permissions to `service_role` because it skips RLS but still checks table grants.
- Use UUIDs with `gen_random_uuid()` instead of `serial`/`bigserial` IDs so we don't have to manage extra sequence permissions.

## How to Reply to Me

- Before writing code, briefly explain in simple everyday English what you are about to create and why.
- Keep files small, readable, and strictly inside the folders I ask for.
- Do not install any new package without listing its exact name and why we need it first.
- After finishing, tell me exact steps to test that the feature works (and how to test if invalid input gets blocked).

````[cite: 2]

*(What each line prevents: outdated `middleware.ts` files, leaked secret keys, losing ₹0.01 when splitting ₹100 three ways, double-click duplicates, silent fake deletes, and mystery packages[cite: 2].)*

---

### 3. Lock Your Complete `docs/CONTRACT.md` Right Now

**What is actually going on here?**
This file is the **single agreement between all 4 teammates**—Frontend, Backend, LLD, and HLD[cite: 2]. Paste this directly into `docs/CONTRACT.md`, share it with your team for a quick thumbs-up, and nobody will ever guess different names like `amount` vs `amount_paise`.

```markdown
# SplitSmart Shared Contract (v1)

## 1. Money & Data Conventions
- All money is stored as whole integer paise (`BIGINT`, e.g., `10050` = ₹100.50).
- Currency is a 3-letter ISO code (`CHAR(3)`, default `'INR'`).
- Percentage splits use integer basis points (`percent_bps`): `10000` = 100.00%, `5000` = 50.00%, `3333` = 33.33%.
- Dates use ISO 8601 UTC strings in JSON and `TIMESTAMPTZ` in Postgres.
- All IDs are UUIDs.

## 2. Database Tables (Postgres + RLS ON for ALL)
1. `users`: `id` (UUID PK -> `auth.users.id`), `display_name` (TEXT), `email` (TEXT UNIQUE), `upi_id` (TEXT NULL), `created_at`
2. `groups`: `id` (UUID PK), `name` (TEXT), `currency` (CHAR(3) DEFAULT `'INR'`), `created_by` (UUID -> `users.id`), `created_at`
3. `group_members`: `group_id` (UUID -> `groups.id`), `user_id` (UUID -> `users.id`), `role` (`'admin' | 'member'`), `joined_at` — Composite PK (`group_id`, `user_id`)
4. `expenses`: `id` (UUID PK), `group_id`, `paid_by` (UUID -> `users.id`), `description` (TEXT), `amount_paise` (BIGINT CHECK `> 0`), `currency` (CHAR(3)), `split_type` (`'equal' | 'exact' | 'percent'`), `status` (`'active' | 'reversed'`), `reversal_of_id` (UUID NULL -> `expenses.id`), `created_by` (UUID -> `users.id`), `created_at`, `deleted_at` (TIMESTAMPTZ NULL)
5. `expense_splits`: `id` (UUID PK), `expense_id` (UUID -> `expenses.id`), `user_id` (UUID -> `users.id`), `amount_paise` (BIGINT CHECK `> 0`), `percent_bps` (INT NULL CHECK `> 0 AND <= 10000`) — UNIQUE (`expense_id`, `user_id`)
6. `settlements`: `id` (UUID PK), `group_id`, `from_user_id` (UUID -> `users.id`), `to_user_id` (UUID -> `users.id`), `amount_paise` (BIGINT CHECK `> 0`), `currency` (CHAR(3)), `note` (TEXT NULL), `status` (`'active' | 'reversed'`), `reversal_of_id` (UUID NULL -> `settlements.id`), `created_by` (UUID -> `users.id`), `created_at` — CHECK (`from_user_id <> to_user_id`)
7. `idempotency_keys`: `key` (UUID PK), `user_id` (UUID -> `users.id`), `endpoint` (TEXT), `request_hash` (TEXT), `status` (`'in_progress' | 'completed'`), `response_status` (INT NULL), `response_body` (JSONB NULL), `created_at`, `expires_at`

## 3. Standard Error Response Shape (Every API Route)
```json
{
  "error": {
    "code": "INVALID_SPLIT_TOTAL",
    "message": "Splits must add up to 10000 paise, but got 9999.",
    "details": {}
  }
}
````
