# SplitSmart Shared Contract (v1)

## 1. Money & Data Rules

- All money is stored as whole integer paise (`BIGINT`, e.g., `10050` = ₹100.50). Never use decimals or floats for money.
- Currency is a 3-letter uppercase code (`CHAR(3)`, default `'INR'`).
- Percentage splits use whole numbers called basis points (`percent_bps`): `10000` = 100.00%, `5000` = 50.00%, `3333` = 33.33%.
- Dates use ISO 8601 UTC text in JSON and `TIMESTAMPTZ` in Postgres.
- All record IDs are UUIDs.

## 2. Database Tables (Postgres + Privacy Locks ON for ALL 7)

1. `users` — `id` (UUID PK -> `auth.users.id`), `display_name` (TEXT), `email` (TEXT UNIQUE), `upi_id` (TEXT NULL), `created_at` (TIMESTAMPTZ)
2. `groups` — `id` (UUID PK), `name` (TEXT), `currency` (CHAR(3) DEFAULT `'INR'`), `created_by` (UUID -> `users.id`), `created_at` (TIMESTAMPTZ)
3. `group_members` — `group_id` (UUID -> `groups.id`), `user_id` (UUID -> `users.id`), `role` (`'admin' | 'member'`), `joined_at` (TIMESTAMPTZ) — Primary Key (`group_id`, `user_id`)
4. `expenses` — `id` (UUID PK), `group_id` (UUID -> `groups.id`), `paid_by` (UUID -> `users.id`), `description` (TEXT), `amount_paise` (BIGINT CHECK `> 0`), `currency` (CHAR(3)), `split_type` (`'equal' | 'exact' | 'percent'`), `status` (`'active' | 'reversed'`), `reversal_of_id` (UUID NULL -> `expenses.id`), `created_by` (UUID -> `users.id`), `created_at` (TIMESTAMPTZ), `deleted_at` (TIMESTAMPTZ NULL)
5. `expense_splits` — `id` (UUID PK), `expense_id` (UUID -> `expenses.id`), `user_id` (UUID -> `users.id`), `amount_paise` (BIGINT CHECK `> 0`), `percent_bps` (INT NULL CHECK `> 0 AND <= 10000`) — UNIQUE (`expense_id`, `user_id`)
6. `settlements` — `id` (UUID PK), `group_id` (UUID -> `groups.id`), `from_user_id` (UUID -> `users.id`), `to_user_id` (UUID -> `users.id`), `amount_paise` (BIGINT CHECK `> 0`), `currency` (CHAR(3)), `note` (TEXT NULL), `status` (`'active' | 'reversed'`), `reversal_of_id` (UUID NULL -> `settlements.id`), `created_by` (UUID -> `users.id`), `created_at` (TIMESTAMPTZ) — CHECK (`from_user_id <> to_user_id`)
7. `idempotency_keys` — `key` (UUID PK), `user_id` (UUID -> `users.id`), `endpoint` (TEXT), `request_hash` (TEXT), `status` (`'in_progress' | 'completed'`), `response_status` (INT NULL), `response_body` (JSONB NULL), `created_at` (TIMESTAMPTZ), `expires_at` (TIMESTAMPTZ)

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

_(For `exact`, each item includes `"amount_paise"`. For `percent`, each item includes `"percent_bps"`, summing to `10000`.)_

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

_(Positive = owed money. Negative = owes money. Sum of all `net_balance_paise` must equal `0`.)_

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

- `GET /api/groups` & `POST /api/groups` — list your groups / create a new group (creator becomes `'admin'`).
- `GET /api/groups/{id}/expenses` — list active and reversed expenses for the activity timeline.
- `POST /api/groups/{id}/expenses/{expenseId}/reverse` — mark an expense `'reversed'` and log a reversal entry instead of deleting it.
- `POST /api/groups/{id}/members` — add an existing user by email to the group (admin only).
