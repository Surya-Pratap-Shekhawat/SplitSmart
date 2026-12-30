# SplitSmart Shared Contract (v1 — Hardened with `002_hardening.sql`)

## 1. Money & Data Rules

- All money is stored as whole integer paise (`BIGINT`, e.g., `10050` = ₹100.50). Never use decimals or floats for money.
- Single-row money values are capped at `1` to `999999999999` paise (~₹1,000 crore) so values stay safely inside JavaScript's exact integer range (`Number.MAX_SAFE_INTEGER`).
- Currency is a 3-letter uppercase code (`CHAR(3)`, default `'INR'`) restricted to supported 2-decimal currencies: `'INR'`, `'USD'`, `'EUR'`, `'GBP'`. (Zero-decimal currencies like `JPY` require separate minor-unit rules and are excluded in v1.)
- Percentage splits use whole numbers called basis points (`percent_bps`): `10000` = 100.00%, `5000` = 50.00%, `3333` = 33.33%.
  - `percent` splits require every item's `percent_bps` in `1..10000` and totaling exactly `10000`.
  - `equal` and `exact` splits must NOT include `percent_bps`.
  - Any split that produces a zero-paise share is rejected.
- Dates use ISO 8601 UTC text in JSON and `TIMESTAMPTZ` in Postgres.
- All record IDs are UUIDs.

## 2. Database Tables (Postgres + Privacy Locks ON for ALL 7)

1. `users` — `id` (UUID PK -> `auth.users.id`), `display_name` (TEXT), `email` (TEXT UNIQUE NULL — synced on `auth.users` email updates; readable by self only, never exposed to peers), `upi_id` (TEXT NULL), `created_at` (TIMESTAMPTZ)
2. `groups` — `id` (UUID PK), `name` (TEXT), `currency` (CHAR(3) DEFAULT `'INR'`, CHECK `IN ('INR', 'USD', 'EUR', 'GBP')`), `created_by` (UUID -> `users.id`), `created_at` (TIMESTAMPTZ)
3. `group_members` — `group_id` (UUID -> `groups.id`), `user_id` (UUID -> `users.id`), `role` (`'admin' | 'member'`), `joined_at` (TIMESTAMPTZ) — Primary Key (`group_id`, `user_id`). *(Removing or demoting the last admin is blocked; members referenced by financial history cannot be hard-deleted due to `ON DELETE RESTRICT`.)*
4. `expenses` — `id` (UUID PK), `group_id` (UUID -> `groups.id`), `paid_by` (UUID -> `users.id`), `description` (TEXT), `amount_paise` (BIGINT CHECK `BETWEEN 1 AND 999999999999`), `currency` (CHAR(3) CHECK `IN ('INR', 'USD', 'EUR', 'GBP')`), `split_type` (`'equal' | 'exact' | 'percent'`), `status` (`'active' | 'reversed'`), `reversal_of_id` (UUID NULL -> same-group `expenses.id`, unique where not null), `created_by` (UUID -> `users.id`), `created_at` (TIMESTAMPTZ), `deleted_at` (TIMESTAMPTZ NULL), `reversed_by` (UUID NULL -> `users.id`), `reversed_at` (TIMESTAMPTZ NULL) — `UNIQUE (id, group_id)`
   - *When `status = 'active'`, `deleted_at`, `reversed_by`, and `reversed_at` are all `NULL`. When `status = 'reversed'`, all three are `NOT NULL`.*
5. `expense_splits` — `id` (UUID PK), `expense_id` (UUID -> `expenses.id`), `group_id` (UUID NOT NULL), `user_id` (UUID -> `users.id`), `amount_paise` (BIGINT CHECK `BETWEEN 1 AND 999999999999`), `percent_bps` (INT NULL CHECK `BETWEEN 1 AND 10000`) — `UNIQUE (expense_id, user_id)`, same-group composite FKs `(expense_id, group_id)` -> `expenses(id, group_id)` and `(group_id, user_id)` -> `group_members(group_id, user_id)` (`ON DELETE RESTRICT`).
   - *A deferred Postgres constraint trigger guarantees at least one split exists and `SUM(amount_paise) = expense.amount_paise` on every commit.*
6. `settlements` — `id` (UUID PK), `group_id` (UUID -> `groups.id`), `from_user_id` (UUID -> `users.id`), `to_user_id` (UUID -> `users.id`), `amount_paise` (BIGINT CHECK `BETWEEN 1 AND 999999999999`), `currency` (CHAR(3) CHECK `IN ('INR', 'USD', 'EUR', 'GBP')`), `note` (TEXT NULL), `status` (`'active' | 'reversed'`), `reversal_of_id` (UUID NULL -> same-group `settlements.id`, unique where not null), `created_by` (UUID -> `users.id`), `created_at` (TIMESTAMPTZ), `reversed_by` (UUID NULL -> `users.id`), `reversed_at` (TIMESTAMPTZ NULL) — `CHECK (from_user_id <> to_user_id)`, `UNIQUE (id, group_id)`
   - *When `status = 'active'`, `reversed_by` and `reversed_at` are `NULL`. When `status = 'reversed'`, both are `NOT NULL`.*
7. `idempotency_keys` — `user_id` (UUID -> `users.id`), `endpoint` (TEXT), `key` (UUID), `request_hash` (TEXT), `status` (`'in_progress' | 'completed'`), `response_status` (INT NULL), `response_body` (JSONB NULL), `created_at` (TIMESTAMPTZ), `expires_at` (TIMESTAMPTZ) — **Composite Primary Key (`user_id`, `endpoint`, `key`)**. *(Zero direct table privileges for `authenticated`; managed exclusively inside trusted RPCs.)*

### Write Access & Atomic RPCs

Direct `INSERT`/`UPDATE`/`DELETE` from `authenticated` (and direct writes from `service_role`) on `expenses`, `expense_splits`, `settlements`, `group_members`, and `idempotency_keys` are revoked. Only safe `SELECT`s, `users(display_name, upi_id)` updates, and `groups(name)` updates remain direct. All mutations acquire the shared group lock (`FOR NO KEY UPDATE`) first and re-verify permissions inside these RPCs (called via a user-scoped client with a real `auth.uid()`):

- `create_group_atomic(p_name, p_currency)`
- `create_expense_atomic(p_group_id, p_idempotency_key, p_description, p_paid_by, p_amount_paise, p_currency, p_split_type, p_splits)`
- `record_settlement_atomic(p_group_id, p_idempotency_key, p_from_user_id, p_to_user_id, p_amount_paise, p_currency, p_note)`
- `reverse_expense_atomic(p_group_id, p_expense_id, p_idempotency_key)`
- `reverse_settlement_atomic(p_group_id, p_settlement_id, p_idempotency_key)`
- `add_group_member_atomic(p_group_id, p_user_id, p_role)`
- `update_group_member_role_atomic(p_group_id, p_user_id, p_role)`
- `remove_group_member_atomic(p_group_id, p_user_id)`
- `get_group_member_profiles(p_group_id)` — returns `(user_id, display_name, upi_id, role, joined_at)` with NO `email` column.

## 3. Standard Error Response (Every Backend Route)

```json
{
  "error": {
    "code": "INVALID_SPLIT_TOTAL",
    "message": "Splits must add up to 10000 paise, but got 9999.",
    "details": {}
  }
}
```

Common codes: `UNAUTHORIZED` (401), `FORBIDDEN` (403), `NOT_FOUND` (404), `VALIDATION_ERROR` (400), `INVALID_SPLIT_TOTAL` (400), `MISSING_IDEMPOTENCY_KEY` (400), `IDEMPOTENCY_CONFLICT` (409), `IDEMPOTENCY_MISMATCH` (422), `INTERNAL_ERROR` (500).

Hardening domain extensions (added by `002_hardening.sql`): `CONFLICT` (409), `ALREADY_REVERSED` (409), `LAST_ADMIN_REQUIRED` (409), `SETTLEMENT_NOT_OWED` (409), `SETTLEMENT_NOT_DUE` (409), `SETTLEMENT_EXCEEDS_DEBT` (409), `SETTLEMENT_CURRENCY_MISMATCH` (400).

## 4. Core API Routes

### A. `POST /api/groups/{id}/expenses`

- Required header: `Idempotency-Key: <uuid-v4>` (blocks accidental double-click duplicates)
- Request body:

```json
{
  "description": "Dinner at Saravana Bhavan",
  "paid_by": "<user-uuid>",
  "amount_paise": 10000,
  "currency": "INR",
  "split_type": "equal",
  "splits": [
    { "user_id": "<u1>" },
    { "user_id": "<u2>" },
    { "user_id": "<u3>" }
  ]
}
```

*(For `exact`, each item includes `"amount_paise"`. For `percent`, each item includes `"percent_bps"`, summing to `10000`.)*

- Response `201 Created`: returns the saved `expense` object plus the computed `splits` array (for ₹100 split 3 ways: `3334`, `3333`, `3333` — total stays `10000`).

### B. `GET /api/groups/{id}/balances`

- Response `200 OK`:

```json
{
  "group_id": "<group-uuid>",
  "currency": "INR",
  "balances": [
    { "user_id": "<u1>", "display_name": "Aarav", "net_balance_paise": 6666 },
    { "user_id": "<u2>", "display_name": "Diya", "net_balance_paise": -3333 },
    { "user_id": "<u3>", "display_name": "Kabir", "net_balance_paise": -3333 }
  ]
}
```

*(Positive = owed money. Negative = owes money. Sum of all `net_balance_paise` must equal `0`.)*

### C. `GET /api/groups/{id}/simplified-debts?mode=greedy`

- Query param: `mode` = `greedy` (default) or `optimal`
- Response `200 OK`:

```json
{
  "group_id": "<group-uuid>",
  "currency": "INR",
  "mode": "greedy",
  "transfers": [
    {
      "from_user_id": "<u2>",
      "to_user_id": "<u1>",
      "amount_paise": 3333,
      "upi_uri": "upi://pay?..."
    }
  ]
}
```

### D. `POST /api/groups/{id}/settlements`

- Required header: `Idempotency-Key: <uuid-v4>`
- Request body:

```json
{
  "from_user_id": "<u2>",
  "to_user_id": "<u1>",
  "amount_paise": 3333,
  "currency": "INR",
  "note": "Paid via GPay"
}
```

- Response `201 Created`: returns the saved `settlement` record.

## 5. Supporting Routes (So the Full App Works End-to-End)

- `GET /api/groups` & `POST /api/groups` — list your groups / create a new group via `create_group_atomic` (creator becomes `'admin'`).
- `GET /api/groups/{id}/expenses` — list active and reversed expenses for the activity timeline.
- `POST /api/groups/{id}/expenses/{expenseId}/reverse` — requires `Idempotency-Key`; calls `reverse_expense_atomic` to mark `'reversed'` and log `reversed_by` + `reversed_at`.
- `POST /api/groups/{id}/settlements/{settlementId}/reverse` — requires `Idempotency-Key`; calls `reverse_settlement_atomic` to mark `'reversed'` and log `reversed_by` + `reversed_at`.
- `POST /api/groups/{id}/members` — add an existing user by email to the group (admin only; peer reads use `get_group_member_profiles` without email).

## 6. Hardening Changes Log (from `supabase/002_hardening.sql`)

- `idempotency_keys` primary key changed from `(key)` to `(user_id, endpoint, key)`.
- `expense_splits` gained `group_id` (composite FKs + deferred split-sum constraint trigger).
- `expenses` and `settlements` gained `reversed_by` and `reversed_at` audit columns, `UNIQUE (id, group_id)`, and same-group unique `reversal_of_id` rules.
- `users.email` is nullable-safe, synced from `auth.users`, and restricted to self-read only.
- Money is capped at `999999999999` paise and currencies are restricted to `'INR' | 'USD' | 'EUR' | 'GBP'`.
- All mutation paths switched to atomic RPCs using the shared `FOR NO KEY UPDATE` group lock.