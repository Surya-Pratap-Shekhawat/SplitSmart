-- ============================================================================
-- SplitSmart — Hardening Migration (supabase/002_hardening.sql)
-- Upgrades supabase/001_schema.sql IN PLACE (no dropped tables or data).
--
-- Adds least-privilege default revokes, write-via-RPC lockdown, privacy-safe
-- profile reads, safe JS integer bounds, currency allowlist, same-group
-- composite keys, reversal audit trail, auth email sync, non-manipulable
-- timestamps, deferred split-sum invariant trigger, unified FOR NO KEY UPDATE
-- group lock, scoped transactional idempotency (zero pgcrypto dependency),
-- atomic expense/group/membership/reversal RPCs, and last-admin protection.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. DEFAULT PRIVILEGES, TABLE GRANTS & OBSOLETE POLICY CLEANUP
-- Locks future objects created by postgres, removes direct write grants even
-- on service_role, and restricts authenticated users to safe reads/RPCs only.
-- ============================================================================

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated, service_role;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE ALL ON SEQUENCES FROM PUBLIC, anon, authenticated, service_role;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon, authenticated, service_role;

-- Reset all 7 existing tables before granting back strictly minimum access.
-- Note: service_role bypasses RLS, NOT table grants.
REVOKE ALL ON TABLE
  public.users,
  public.groups,
  public.group_members,
  public.expenses,
  public.expense_splits,
  public.settlements,
  public.idempotency_keys
FROM PUBLIC, anon, authenticated, service_role;

-- service_role: SELECT ONLY (lib/supabase/admin.ts only looks up user profiles
-- by email during admin invite checks; zero direct writes bypassing invariants)
GRANT SELECT ON TABLE
  public.users,
  public.groups,
  public.group_members,
  public.expenses,
  public.expense_splits,
  public.settlements,
  public.idempotency_keys
TO service_role;

-- authenticated: column-safe profile/group rename edits + read access for app
-- (group_members SELECT preserved for lib/api/auth.ts role checks).
-- Zero privileges on idempotency_keys; zero direct writes on ledger/members.
GRANT SELECT ON TABLE public.users TO authenticated;
GRANT UPDATE (display_name, upi_id) ON TABLE public.users TO authenticated;

GRANT SELECT ON TABLE public.groups TO authenticated;
GRANT UPDATE (name) ON TABLE public.groups TO authenticated;

GRANT SELECT ON TABLE public.group_members TO authenticated;
GRANT SELECT ON TABLE public.expenses TO authenticated;
GRANT SELECT ON TABLE public.expense_splits TO authenticated;
GRANT SELECT ON TABLE public.settlements TO authenticated;

-- Drop obsolete write RLS policies and broad shared-group users read policy
DROP POLICY IF EXISTS users_select_self_or_shared_group ON public.users;
DROP POLICY IF EXISTS groups_insert_self_creator ON public.groups;
DROP POLICY IF EXISTS group_members_insert_admin ON public.group_members;
DROP POLICY IF EXISTS group_members_update_admin ON public.group_members;
DROP POLICY IF EXISTS group_members_delete_admin ON public.group_members;
DROP POLICY IF EXISTS expenses_insert_member ON public.expenses;
DROP POLICY IF EXISTS expenses_update_creator_or_admin ON public.expenses;
DROP POLICY IF EXISTS expense_splits_insert_member ON public.expense_splits;
DROP POLICY IF EXISTS settlements_update_creator_or_admin ON public.settlements;
DROP POLICY IF EXISTS idempotency_keys_select_own ON public.idempotency_keys;
DROP POLICY IF EXISTS idempotency_keys_insert_own ON public.idempotency_keys;
DROP POLICY IF EXISTS idempotency_keys_update_own ON public.idempotency_keys;
DROP POLICY IF EXISTS idempotency_keys_delete_own ON public.idempotency_keys;

-- Tighten public.users SELECT so group members cannot read raw emails via Data API
CREATE POLICY users_select_self
  ON public.users
  FOR SELECT
  TO authenticated
  USING (id = (SELECT auth.uid()));

-- Drop unused helper now that users_select_self_or_shared_group is removed
DROP FUNCTION IF EXISTS public.shares_group_with(UUID);

-- Ensure remaining RLS helpers keep explicit least-privilege EXECUTE grants
REVOKE EXECUTE ON FUNCTION
  public.is_group_member(UUID),
  public.is_group_admin(UUID)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
  public.is_group_member(UUID),
  public.is_group_admin(UUID)
TO authenticated, service_role;

-- ============================================================================
-- 2. SAFE SCHEMA EVOLUTIONS (ADDITIVE & NON-DESTRUCTIVE)
-- Caps amounts safely below JS Number.MAX_SAFE_INTEGER, restricts currencies
-- to supported 2-decimal ISO codes, enforces same-group composite FKs, adds
-- reversal actor/timestamp audit columns, scopes idempotency_keys PK, and
-- allows nullable emails for email-less auth providers.
-- ============================================================================

-- 2A. Safe JavaScript integer ceiling (~INR 1,000 crore per row)
ALTER TABLE public.expenses
  DROP CONSTRAINT IF EXISTS expenses_amount_paise_check;
ALTER TABLE public.expenses
  ADD CONSTRAINT expenses_amount_paise_check
    CHECK (amount_paise BETWEEN 1 AND 999999999999);

ALTER TABLE public.expense_splits
  DROP CONSTRAINT IF EXISTS expense_splits_amount_paise_check;
ALTER TABLE public.expense_splits
  ADD CONSTRAINT expense_splits_amount_paise_check
    CHECK (amount_paise BETWEEN 1 AND 999999999999);

ALTER TABLE public.settlements
  DROP CONSTRAINT IF EXISTS settlements_amount_paise_check;
ALTER TABLE public.settlements
  ADD CONSTRAINT settlements_amount_paise_check
    CHECK (amount_paise BETWEEN 1 AND 999999999999);

-- 2B. Supported 2-decimal currency allowlist
-- Zero-decimal currencies (e.g., JPY) require separate minor-unit handling.
ALTER TABLE public.groups
  DROP CONSTRAINT IF EXISTS groups_currency_check;
ALTER TABLE public.groups
  ADD CONSTRAINT groups_currency_check
    CHECK (currency IN ('INR', 'USD', 'EUR', 'GBP'));

ALTER TABLE public.expenses
  DROP CONSTRAINT IF EXISTS expenses_currency_check;
ALTER TABLE public.expenses
  ADD CONSTRAINT expenses_currency_check
    CHECK (currency IN ('INR', 'USD', 'EUR', 'GBP'));

ALTER TABLE public.settlements
  DROP CONSTRAINT IF EXISTS settlements_currency_check;
ALTER TABLE public.settlements
  ADD CONSTRAINT settlements_currency_check
    CHECK (currency IN ('INR', 'USD', 'EUR', 'GBP'));

-- 2C. Same-group composite keys on expenses, settlements, and expense_splits
ALTER TABLE public.expenses
  ADD CONSTRAINT expenses_id_group_id_key UNIQUE (id, group_id);

ALTER TABLE public.settlements
  ADD CONSTRAINT settlements_id_group_id_key UNIQUE (id, group_id);

ALTER TABLE public.expense_splits
  ADD COLUMN IF NOT EXISTS group_id UUID;

UPDATE public.expense_splits AS es
SET group_id = e.group_id
FROM public.expenses AS e
WHERE e.id = es.expense_id
  AND es.group_id IS NULL;

ALTER TABLE public.expense_splits
  ALTER COLUMN group_id SET NOT NULL;

ALTER TABLE public.expense_splits
  DROP CONSTRAINT IF EXISTS expense_splits_expense_id_fkey;

ALTER TABLE public.expense_splits
  ADD CONSTRAINT expense_splits_expense_group_fk
    FOREIGN KEY (expense_id, group_id)
    REFERENCES public.expenses(id, group_id)
    ON DELETE RESTRICT;

-- Members referenced by financial history cannot be hard-deleted due to
-- ON DELETE RESTRICT; soft/inactive membership is intentionally deferred in v1.
ALTER TABLE public.expense_splits
  ADD CONSTRAINT expense_splits_group_member_fk
    FOREIGN KEY (group_id, user_id)
    REFERENCES public.group_members(group_id, user_id)
    ON DELETE RESTRICT;

CREATE INDEX IF NOT EXISTS idx_expense_splits_group_user
  ON public.expense_splits (group_id, user_id);

-- Simplify expense_splits SELECT policy to use group_id directly (avoids join)
DROP POLICY IF EXISTS expense_splits_select_member ON public.expense_splits;
CREATE POLICY expense_splits_select_member
  ON public.expense_splits
  FOR SELECT
  TO authenticated
  USING (public.is_group_member(group_id));

-- 2D. Reversal audit trail columns, status consistency & same-group reversal FKs
ALTER TABLE public.expenses
  ADD COLUMN IF NOT EXISTS reversed_by UUID NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMPTZ NULL;

ALTER TABLE public.settlements
  ADD COLUMN IF NOT EXISTS reversed_by UUID NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMPTZ NULL;

-- Backfill any pre-existing reversed rows from 001_schema.sql testing so the
-- strict CHECK constraints apply cleanly without losing history.
ALTER TABLE public.expenses DISABLE TRIGGER trg_protect_expense_immutability;
UPDATE public.expenses
SET
  deleted_at = COALESCE(deleted_at, now()),
  reversed_by = COALESCE(reversed_by, created_by),
  reversed_at = COALESCE(reversed_at, deleted_at, now())
WHERE status = 'reversed'
  AND (deleted_at IS NULL OR reversed_by IS NULL OR reversed_at IS NULL);
ALTER TABLE public.expenses ENABLE TRIGGER trg_protect_expense_immutability;

ALTER TABLE public.settlements DISABLE TRIGGER trg_protect_settlement_immutability;
UPDATE public.settlements
SET
  reversed_by = COALESCE(reversed_by, created_by),
  reversed_at = COALESCE(reversed_at, now())
WHERE status = 'reversed'
  AND (reversed_by IS NULL OR reversed_at IS NULL);
ALTER TABLE public.settlements ENABLE TRIGGER trg_protect_settlement_immutability;

ALTER TABLE public.expenses
  DROP CONSTRAINT IF EXISTS expenses_status_deleted_at_chk;
ALTER TABLE public.expenses
  ADD CONSTRAINT expenses_status_reversal_chk
    CHECK (
      (status = 'active' AND deleted_at IS NULL AND reversed_by IS NULL AND reversed_at IS NULL)
      OR
      (status = 'reversed' AND deleted_at IS NOT NULL AND reversed_by IS NOT NULL AND reversed_at IS NOT NULL)
    );

ALTER TABLE public.settlements
  ADD CONSTRAINT settlements_status_reversal_chk
    CHECK (
      (status = 'active' AND reversed_by IS NULL AND reversed_at IS NULL)
      OR
      (status = 'reversed' AND reversed_by IS NOT NULL AND reversed_at IS NOT NULL)
    );

-- Composite same-group FKs on reversal_of_id (MATCH SIMPLE skips when NULL)
ALTER TABLE public.expenses
  DROP CONSTRAINT IF EXISTS expenses_reversal_of_id_fkey;
ALTER TABLE public.expenses
  ADD CONSTRAINT expenses_reversal_of_same_group_fk
    FOREIGN KEY (reversal_of_id, group_id)
    REFERENCES public.expenses(id, group_id)
    ON DELETE RESTRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_expenses_reversal_of_unique
  ON public.expenses (reversal_of_id)
  WHERE reversal_of_id IS NOT NULL;

ALTER TABLE public.settlements
  DROP CONSTRAINT IF EXISTS settlements_reversal_of_id_fkey;
ALTER TABLE public.settlements
  ADD CONSTRAINT settlements_reversal_of_same_group_fk
    FOREIGN KEY (reversal_of_id, group_id)
    REFERENCES public.settlements(id, group_id)
    ON DELETE RESTRICT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_settlements_reversal_of_unique
  ON public.settlements (reversal_of_id)
  WHERE reversal_of_id IS NOT NULL;

-- 2E. Scoped idempotency_keys composite primary key + cleanup index
UPDATE public.idempotency_keys
SET response_body = NULL
WHERE status = 'in_progress' AND response_body IS NOT NULL;

UPDATE public.idempotency_keys
SET response_body = '{}'::JSONB
WHERE status = 'completed' AND response_body IS NULL;

ALTER TABLE public.idempotency_keys
  DROP CONSTRAINT IF EXISTS idempotency_keys_pkey;
ALTER TABLE public.idempotency_keys
  ADD CONSTRAINT idempotency_keys_pkey PRIMARY KEY (user_id, endpoint, key);

ALTER TABLE public.idempotency_keys
  DROP CONSTRAINT IF EXISTS idempotency_keys_status_response_chk;
ALTER TABLE public.idempotency_keys
  ADD CONSTRAINT idempotency_keys_status_response_chk
    CHECK (
      (status = 'in_progress' AND response_status IS NULL AND response_body IS NULL)
      OR
      (status = 'completed' AND response_status IS NOT NULL AND response_body IS NOT NULL)
    );

CREATE INDEX IF NOT EXISTS idx_idempotency_keys_expires_at
  ON public.idempotency_keys (expires_at);

-- 2F. Email-less auth compatibility (Postgres UNIQUE allows multiple NULLs)
ALTER TABLE public.users
  ALTER COLUMN email DROP NOT NULL;

-- ============================================================================
-- 3. HARDENED TRIGGERS & DEFERRED SPLIT-SUM FINANCIAL INVARIANT
-- Syncs auth email changes, prevents client-forged created_at timestamps,
-- locks reversal metadata once set, enforces split-method percent_bps rules,
-- and verifies exact split sums inside Postgres at transaction commit time.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.handle_auth_user_email_updated()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.users
  SET email = NEW.email
  WHERE id = NEW.id
    AND email IS DISTINCT FROM NEW.email;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_email_updated ON auth.users;
CREATE TRIGGER on_auth_user_email_updated
  AFTER UPDATE OF email ON auth.users
  FOR EACH ROW
  WHEN (OLD.email IS DISTINCT FROM NEW.email)
  EXECUTE FUNCTION public.handle_auth_user_email_updated();

CREATE OR REPLACE FUNCTION public.enforce_new_group_created_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_new_group_created_at ON public.groups;
CREATE TRIGGER trg_enforce_new_group_created_at
  BEFORE INSERT ON public.groups
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_new_group_created_at();

CREATE OR REPLACE FUNCTION public.verify_expense_split_member()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_group_id UUID;
  v_split_type TEXT;
BEGIN
  SELECT e.group_id, e.split_type
  INTO v_group_id, v_split_type
  FROM public.expenses AS e
  WHERE e.id = NEW.expense_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Parent expense does not exist.'
      USING ERRCODE = '23503';
  END IF;

  IF NEW.group_id IS DISTINCT FROM v_group_id THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Split group_id must match parent expense group_id.'
      USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.group_members AS gm
    WHERE gm.group_id = v_group_id
      AND gm.user_id = NEW.user_id
  ) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Split participant must be a member of the expense group.'
      USING ERRCODE = '23514';
  END IF;

  IF v_split_type = 'percent' THEN
    IF NEW.percent_bps IS NULL OR NEW.percent_bps < 1 OR NEW.percent_bps > 10000 THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: Percent splits require percent_bps between 1 and 10000.'
        USING ERRCODE = '23514';
    END IF;
  ELSIF v_split_type IN ('equal', 'exact') THEN
    IF NEW.percent_bps IS NOT NULL THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: Equal and exact splits must not include percent_bps.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_verify_expense_split_member ON public.expense_splits;
CREATE TRIGGER trg_verify_expense_split_member
  BEFORE INSERT OR UPDATE ON public.expense_splits
  FOR EACH ROW
  EXECUTE FUNCTION public.verify_expense_split_member();

CREATE OR REPLACE FUNCTION public.enforce_new_expense_active()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_group_currency CHAR(3);
BEGIN
  IF NEW.status <> 'active' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: New expenses must be created with status active.'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.deleted_at IS NOT NULL OR NEW.reversed_by IS NOT NULL OR NEW.reversed_at IS NOT NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: New expenses cannot have reversal metadata set.'
      USING ERRCODE = '23514';
  END IF;

  SELECT g.currency
  INTO v_group_currency
  FROM public.groups AS g
  WHERE g.id = NEW.group_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Parent group does not exist.'
      USING ERRCODE = '23503';
  END IF;

  IF NEW.currency IS DISTINCT FROM v_group_currency THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Expense currency (%) must match group currency (%).',
      NEW.currency, v_group_currency
      USING ERRCODE = '23514';
  END IF;

  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.enforce_new_settlement_active()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_group_currency CHAR(3);
BEGIN
  IF NEW.status <> 'active' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: New settlements must be created with status active.'
      USING ERRCODE = '23514';
  END IF;

  IF NEW.reversed_by IS NOT NULL OR NEW.reversed_at IS NOT NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: New settlements cannot have reversal metadata set.'
      USING ERRCODE = '23514';
  END IF;

  SELECT g.currency
  INTO v_group_currency
  FROM public.groups AS g
  WHERE g.id = NEW.group_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Parent group does not exist.'
      USING ERRCODE = '23503';
  END IF;

  IF NEW.currency IS DISTINCT FROM v_group_currency THEN
    RAISE EXCEPTION 'SETTLEMENT_CURRENCY_MISMATCH: Settlement currency must match group currency (%).',
      v_group_currency
      USING ERRCODE = '23514';
  END IF;

  NEW.created_at := pg_catalog.now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_enforce_new_settlement_active ON public.settlements;
CREATE TRIGGER trg_enforce_new_settlement_active
  BEFORE INSERT ON public.settlements
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_new_settlement_active();

CREATE OR REPLACE FUNCTION public.protect_expense_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.group_id IS DISTINCT FROM OLD.group_id
     OR NEW.paid_by IS DISTINCT FROM OLD.paid_by
     OR NEW.description IS DISTINCT FROM OLD.description
     OR NEW.amount_paise IS DISTINCT FROM OLD.amount_paise
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.split_type IS DISTINCT FROM OLD.split_type
     OR NEW.reversal_of_id IS DISTINCT FROM OLD.reversal_of_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'IMMUTABLE_EXPENSE: Only reversal fields (active -> reversed) may be updated on expenses.'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'reversed' AND (
       NEW.status IS DISTINCT FROM OLD.status
       OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at
       OR NEW.reversed_by IS DISTINCT FROM OLD.reversed_by
       OR NEW.reversed_at IS DISTINCT FROM OLD.reversed_at
     ) THEN
    RAISE EXCEPTION 'IMMUTABLE_EXPENSE: Reversed expenses and their audit metadata cannot be modified.'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'active' AND NEW.status = 'active' AND (
       NEW.deleted_at IS DISTINCT FROM OLD.deleted_at
       OR NEW.reversed_by IS DISTINCT FROM OLD.reversed_by
       OR NEW.reversed_at IS DISTINCT FROM OLD.reversed_at
     ) THEN
    RAISE EXCEPTION 'IMMUTABLE_EXPENSE: Reversal metadata may only be set when reversing an expense.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.protect_settlement_immutability()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.group_id IS DISTINCT FROM OLD.group_id
     OR NEW.from_user_id IS DISTINCT FROM OLD.from_user_id
     OR NEW.to_user_id IS DISTINCT FROM OLD.to_user_id
     OR NEW.amount_paise IS DISTINCT FROM OLD.amount_paise
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.note IS DISTINCT FROM OLD.note
     OR NEW.reversal_of_id IS DISTINCT FROM OLD.reversal_of_id
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'IMMUTABLE_SETTLEMENT: Only reversal fields (active -> reversed) may be updated on settlements.'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'reversed' AND (
       NEW.status IS DISTINCT FROM OLD.status
       OR NEW.reversed_by IS DISTINCT FROM OLD.reversed_by
       OR NEW.reversed_at IS DISTINCT FROM OLD.reversed_at
     ) THEN
    RAISE EXCEPTION 'IMMUTABLE_SETTLEMENT: Reversed settlements and their audit metadata cannot be modified.'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'active' AND NEW.status = 'active' AND (
       NEW.reversed_by IS DISTINCT FROM OLD.reversed_by
       OR NEW.reversed_at IS DISTINCT FROM OLD.reversed_at
     ) THEN
    RAISE EXCEPTION 'IMMUTABLE_SETTLEMENT: Reversal metadata may only be set when reversing a settlement.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.check_expense_splits_invariant()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_expense_ids UUID[];
  v_expense_id UUID;
  v_expense_amount BIGINT;
  v_split_type TEXT;
  v_split_count INT;
  v_split_sum NUMERIC;
  v_bps_sum NUMERIC;
  v_bps_null_count INT;
  v_bps_not_null_count INT;
BEGIN
  IF TG_TABLE_NAME = 'expenses' THEN
    v_expense_ids := ARRAY[NEW.id];
  ELSIF TG_OP = 'UPDATE' AND OLD.expense_id IS DISTINCT FROM NEW.expense_id THEN
    v_expense_ids := ARRAY[OLD.expense_id, NEW.expense_id];
  ELSE
    v_expense_ids := ARRAY[COALESCE(NEW.expense_id, OLD.expense_id)];
  END IF;

  FOREACH v_expense_id IN ARRAY v_expense_ids LOOP
    IF v_expense_id IS NULL THEN
      CONTINUE;
    END IF;

    SELECT e.amount_paise, e.split_type
    INTO v_expense_amount, v_split_type
    FROM public.expenses AS e
    WHERE e.id = v_expense_id;

    IF NOT FOUND THEN
      CONTINUE;
    END IF;

    SELECT
      pg_catalog.count(*)::INT,
      COALESCE(pg_catalog.sum(es.amount_paise::NUMERIC), 0::NUMERIC),
      COALESCE(pg_catalog.sum(es.percent_bps::NUMERIC), 0::NUMERIC),
      pg_catalog.count(*) FILTER (WHERE es.percent_bps IS NULL)::INT,
      pg_catalog.count(*) FILTER (WHERE es.percent_bps IS NOT NULL)::INT
    INTO
      v_split_count,
      v_split_sum,
      v_bps_sum,
      v_bps_null_count,
      v_bps_not_null_count
    FROM public.expense_splits AS es
    WHERE es.expense_id = v_expense_id;

    IF v_split_count < 1 THEN
      RAISE EXCEPTION 'INVALID_SPLIT_TOTAL: Expense % must have at least one split row.',
        v_expense_id
        USING ERRCODE = '23514';
    END IF;

    IF v_split_sum <> v_expense_amount::NUMERIC THEN
      RAISE EXCEPTION 'INVALID_SPLIT_TOTAL: Splits for expense % sum to % paise, expected % paise.',
        v_expense_id, v_split_sum, v_expense_amount
        USING ERRCODE = '23514';
    END IF;

    IF v_split_type = 'percent' THEN
      IF v_bps_null_count > 0 OR v_bps_sum <> 10000::NUMERIC THEN
        RAISE EXCEPTION 'INVALID_SPLIT_TOTAL: Percent splits for expense % must have non-null percent_bps summing to 10000 (got %).',
          v_expense_id, v_bps_sum
          USING ERRCODE = '23514';
      END IF;
    ELSIF v_split_type IN ('equal', 'exact') THEN
      IF v_bps_not_null_count > 0 THEN
        RAISE EXCEPTION 'INVALID_SPLIT_TOTAL: Equal and exact splits for expense % must not include percent_bps.',
          v_expense_id
          USING ERRCODE = '23514';
      END IF;
    END IF;
  END LOOP;

  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_check_expense_splits_invariant_expenses ON public.expenses;
CREATE CONSTRAINT TRIGGER trg_check_expense_splits_invariant_expenses
  AFTER INSERT ON public.expenses
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.check_expense_splits_invariant();

DROP TRIGGER IF EXISTS trg_check_expense_splits_invariant_splits ON public.expense_splits;
CREATE CONSTRAINT TRIGGER trg_check_expense_splits_invariant_splits
  AFTER INSERT OR UPDATE OR DELETE ON public.expense_splits
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION public.check_expense_splits_invariant();

REVOKE EXECUTE ON FUNCTION
  public.handle_new_auth_user(),
  public.handle_auth_user_email_updated(),
  public.handle_new_group_admin(),
  public.enforce_new_group_created_at(),
  public.verify_expense_split_member(),
  public.enforce_new_expense_active(),
  public.enforce_new_settlement_active(),
  public.protect_expense_immutability(),
  public.protect_settlement_immutability(),
  public.check_expense_splits_invariant()
FROM PUBLIC, anon, authenticated, service_role;

-- ============================================================================
-- 4. DROP OBSOLETE UN-IDEMPOTENT RPC OVERLOAD
-- Prevents clients from bypassing idempotency protection via the old signature.
-- ============================================================================

DROP FUNCTION IF EXISTS public.record_settlement_atomic(UUID, UUID, UUID, BIGINT, CHAR(3), TEXT);

-- ============================================================================
-- 5. INTERNAL LOCK, HASH & IDEMPOTENCY HELPERS (NO EXTERNAL EXTENSIONS)
-- Single FOR NO KEY UPDATE group lock order prevents deadlocks and works
-- cleanly behind PgBouncer transaction pooling. Zero pgcrypto dependency.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.canonical_sha256(p_payload TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = ''
AS $$
  SELECT pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(p_payload, 'UTF8')),
    'hex'
  );
$$;

CREATE OR REPLACE FUNCTION public.lock_group_for_mutation(p_group_id UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF p_group_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Group ID is required.'
      USING ERRCODE = '22023';
  END IF;

  -- FOR NO KEY UPDATE serializes mutations within a group without blocking
  -- harmless FK FOR KEY SHARE checks referencing groups(id).
  PERFORM 1
  FROM public.groups AS g
  WHERE g.id = p_group_id
  FOR NO KEY UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'FORBIDDEN: Group is not accessible.'
      USING ERRCODE = '42501';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.check_or_reserve_idempotency(
  p_user_id UUID,
  p_endpoint TEXT,
  p_key UUID,
  p_request_hash TEXT,
  OUT replayed BOOLEAN,
  OUT saved_status INT,
  OUT saved_body JSONB
)
RETURNS RECORD
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_inserted_key UUID;
  v_existing public.idempotency_keys;
BEGIN
  IF p_key IS NULL THEN
    RAISE EXCEPTION 'MISSING_IDEMPOTENCY_KEY: Idempotency-Key header (UUID) is required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_user_id IS NULL OR p_endpoint IS NULL OR pg_catalog.btrim(p_endpoint) = '' THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Idempotency user and endpoint are required.'
      USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.idempotency_keys AS ik
  WHERE ik.user_id = p_user_id
    AND ik.endpoint = p_endpoint
    AND ik.key = p_key
    AND ik.expires_at <= pg_catalog.now();

  INSERT INTO public.idempotency_keys (
    user_id,
    endpoint,
    key,
    request_hash,
    status,
    response_status,
    response_body,
    created_at,
    expires_at
  )
  VALUES (
    p_user_id,
    p_endpoint,
    p_key,
    p_request_hash,
    'in_progress',
    NULL,
    NULL,
    pg_catalog.now(),
    pg_catalog.now() + INTERVAL '24 hours'
  )
  ON CONFLICT (user_id, endpoint, key) DO NOTHING
  RETURNING key INTO v_inserted_key;

  IF v_inserted_key IS NOT NULL THEN
    replayed := false;
    saved_status := NULL;
    saved_body := NULL;
    RETURN;
  END IF;

  SELECT ik.*
  INTO v_existing
  FROM public.idempotency_keys AS ik
  WHERE ik.user_id = p_user_id
    AND ik.endpoint = p_endpoint
    AND ik.key = p_key
  FOR UPDATE;

  IF NOT FOUND OR v_existing.expires_at <= pg_catalog.now() THEN
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: Expired or concurrent idempotency state; please retry.'
      USING ERRCODE = '23505';
  END IF;

  IF v_existing.request_hash IS DISTINCT FROM p_request_hash THEN
    RAISE EXCEPTION 'IDEMPOTENCY_MISMATCH: Idempotency-Key was already used with a different request payload.'
      USING ERRCODE = '23514';
  END IF;

  IF v_existing.status = 'in_progress' THEN
    RAISE EXCEPTION 'IDEMPOTENCY_CONFLICT: An identical request is currently being processed.'
      USING ERRCODE = '23505';
  END IF;

  replayed := true;
  saved_status := v_existing.response_status;
  saved_body := v_existing.response_body;
  RETURN;
END;
$$;

CREATE OR REPLACE FUNCTION public.finalize_idempotency(
  p_user_id UUID,
  p_endpoint TEXT,
  p_key UUID,
  p_status INT,
  p_body JSONB
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_updated INT;
BEGIN
  UPDATE public.idempotency_keys AS ik
  SET
    status = 'completed',
    response_status = p_status,
    response_body = p_body
  WHERE ik.user_id = p_user_id
    AND ik.endpoint = p_endpoint
    AND ik.key = p_key
    AND ik.status = 'in_progress';

  GET DIAGNOSTICS v_updated = ROW_COUNT;

  IF v_updated <> 1 THEN
    RAISE EXCEPTION 'INTERNAL_ERROR: Failed to finalize idempotency reservation.'
      USING ERRCODE = 'P0001';
  END IF;
END;
$$;

REVOKE EXECUTE ON FUNCTION
  public.canonical_sha256(TEXT),
  public.lock_group_for_mutation(UUID),
  public.check_or_reserve_idempotency(UUID, TEXT, UUID, TEXT),
  public.finalize_idempotency(UUID, TEXT, UUID, INT, JSONB)
FROM PUBLIC, anon, authenticated, service_role;

-- ============================================================================
-- 6. CONTROLLED ATOMIC MUTATION RPCS & SAFE PROFILE READER
-- Every RPC requires a real authenticated user (auth.uid()), runs idempotency
-- inside the same transaction as the write, takes lock_group_for_mutation()
-- BEFORE re-checking permissions/balances, and uses exact integer/NUMERIC math.
-- ============================================================================

-- 6A. Create Group (locks creation timestamp + atomic admin assignment)
CREATE OR REPLACE FUNCTION public.create_group_atomic(
  p_name TEXT,
  p_currency CHAR(3) DEFAULT 'INR'
)
RETURNS public.groups
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_name TEXT;
  v_group public.groups;
BEGIN
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.'
      USING ERRCODE = '42501';
  END IF;

  v_name := pg_catalog.btrim(COALESCE(p_name, ''));
  IF pg_catalog.char_length(v_name) < 2 OR pg_catalog.char_length(v_name) > 80 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Group name must be between 2 and 80 characters.'
      USING ERRCODE = '22023';
  END IF;

  IF p_currency IS NULL OR p_currency::TEXT NOT IN ('INR', 'USD', 'EUR', 'GBP') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Currency must be one of INR, USD, EUR, or GBP.'
      USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.groups (name, currency, created_by, created_at)
  VALUES (v_name, p_currency, v_caller_id, pg_catalog.now())
  RETURNING *
  INTO v_group;

  RETURN v_group;
END;
$$;

-- 6B. Create Expense + Splits Atomically (idempotent, exact NUMERIC math)
CREATE OR REPLACE FUNCTION public.create_expense_atomic(
  p_group_id UUID,
  p_idempotency_key UUID,
  p_description TEXT,
  p_paid_by UUID,
  p_amount_paise BIGINT,
  p_currency CHAR(3),
  p_split_type TEXT,
  p_splits JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_description TEXT;
  v_currency CHAR(3);
  v_group_currency CHAR(3);
  v_split_count INT;
  v_elem JSONB;
  v_user_id_text TEXT;
  v_user_id UUID;
  v_seen_users UUID[] := ARRAY[]::UUID[];
  v_amt_text TEXT;
  v_amt_num NUMERIC;
  v_bps_text TEXT;
  v_bps_num NUMERIC;
  v_normalized_items JSONB := '[]'::JSONB;
  v_canonical_splits JSONB;
  v_computed_splits JSONB;
  v_base_paise BIGINT;
  v_remainder_paise BIGINT;
  v_total_amount_num NUMERIC;
  v_total_bps_num NUMERIC;
  v_has_zero_share BOOLEAN;
  v_endpoint TEXT;
  v_request_hash TEXT;
  v_replayed BOOLEAN;
  v_saved_status INT;
  v_saved_body JSONB;
  v_member_count INT;
  v_expense public.expenses;
  v_splits_json JSONB;
  v_body JSONB;
BEGIN
  -- 1. Require real authenticated caller
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.'
      USING ERRCODE = '42501';
  END IF;

  -- 2. Validate scalar inputs and JSON split entries strictly (no floats/strings)
  IF p_group_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Group ID is required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'MISSING_IDEMPOTENCY_KEY: Idempotency-Key header (UUID) is required.'
      USING ERRCODE = '22023';
  END IF;

  v_description := pg_catalog.btrim(COALESCE(p_description, ''));
  IF pg_catalog.char_length(v_description) < 1 OR pg_catalog.char_length(v_description) > 120 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Description must be between 1 and 120 characters.'
      USING ERRCODE = '22023';
  END IF;

  IF p_paid_by IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: paid_by user ID is required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_amount_paise IS NULL OR p_amount_paise < 1 OR p_amount_paise > 999999999999 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: amount_paise must be an integer between 1 and 999999999999.'
      USING ERRCODE = '22023';
  END IF;

  IF p_currency IS NULL OR p_currency::TEXT NOT IN ('INR', 'USD', 'EUR', 'GBP') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Currency must be one of INR, USD, EUR, or GBP.'
      USING ERRCODE = '22023';
  END IF;
  v_currency := p_currency;

  IF p_split_type IS NULL OR p_split_type NOT IN ('equal', 'exact', 'percent') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: split_type must be equal, exact, or percent.'
      USING ERRCODE = '22023';
  END IF;

  IF p_splits IS NULL
     OR pg_catalog.jsonb_typeof(p_splits) <> 'array'
     OR pg_catalog.jsonb_array_length(p_splits) < 1 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: splits must be a non-empty JSON array.'
      USING ERRCODE = '22023';
  END IF;

  FOR v_elem IN
    SELECT elem
    FROM pg_catalog.jsonb_array_elements(p_splits) AS elem
  LOOP
    IF pg_catalog.jsonb_typeof(v_elem) <> 'object' THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: Each split entry must be a JSON object.'
        USING ERRCODE = '22023';
    END IF;

    v_amt_num := NULL;
    v_bps_num := NULL;

    IF NOT (v_elem ? 'user_id') OR pg_catalog.jsonb_typeof(v_elem->'user_id') <> 'string' THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: Each split must contain a string UUID user_id.'
        USING ERRCODE = '22023';
    END IF;

    v_user_id_text := v_elem->>'user_id';
    IF v_user_id_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: Invalid user_id UUID in splits.'
        USING ERRCODE = '22023';
    END IF;
    v_user_id := v_user_id_text::UUID;

    IF v_user_id = ANY(v_seen_users) THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: Duplicate user_id (%) in splits.', v_user_id
        USING ERRCODE = '22023';
    END IF;
    v_seen_users := pg_catalog.array_append(v_seen_users, v_user_id);

    IF p_split_type = 'equal' THEN
      IF (v_elem ? 'percent_bps') OR (v_elem ? 'amount_paise') THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: equal splits must only include user_id.'
          USING ERRCODE = '22023';
      END IF;
    ELSIF p_split_type = 'exact' THEN
      IF v_elem ? 'percent_bps' THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: exact splits must not include percent_bps.'
          USING ERRCODE = '22023';
      END IF;

      IF NOT (v_elem ? 'amount_paise') OR pg_catalog.jsonb_typeof(v_elem->'amount_paise') <> 'number' THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: exact splits require an integer amount_paise.'
          USING ERRCODE = '22023';
      END IF;

      v_amt_text := v_elem->>'amount_paise';
      IF v_amt_text !~ '^[0-9]+$' THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: exact split amount_paise must be a whole positive integer.'
          USING ERRCODE = '22023';
      END IF;

      v_amt_num := v_amt_text::NUMERIC;
      IF v_amt_num < 1 OR v_amt_num > 999999999999 THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: exact split amount_paise must be between 1 and 999999999999.'
          USING ERRCODE = '22023';
      END IF;
    ELSE -- 'percent'
      IF v_elem ? 'amount_paise' THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: percent splits must not include amount_paise.'
          USING ERRCODE = '22023';
      END IF;

      IF NOT (v_elem ? 'percent_bps') OR pg_catalog.jsonb_typeof(v_elem->'percent_bps') <> 'number' THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: percent splits require an integer percent_bps.'
          USING ERRCODE = '22023';
      END IF;

      v_bps_text := v_elem->>'percent_bps';
      IF v_bps_text !~ '^[0-9]+$' THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: percent_bps must be a whole integer between 1 and 10000.'
          USING ERRCODE = '22023';
      END IF;

      v_bps_num := v_bps_text::NUMERIC;
      IF v_bps_num < 1 OR v_bps_num > 10000 THEN
        RAISE EXCEPTION 'VALIDATION_ERROR: percent_bps must be between 1 and 10000.'
          USING ERRCODE = '22023';
      END IF;
    END IF;

    v_normalized_items := v_normalized_items || pg_catalog.jsonb_build_array(
      CASE p_split_type
        WHEN 'equal' THEN
          pg_catalog.jsonb_build_object('user_id', v_user_id)
        WHEN 'exact' THEN
          pg_catalog.jsonb_build_object('user_id', v_user_id, 'amount_paise', v_amt_num::BIGINT)
        ELSE
          pg_catalog.jsonb_build_object('user_id', v_user_id, 'percent_bps', v_bps_num::INT)
      END
    );
  END LOOP;

  v_split_count := pg_catalog.cardinality(v_seen_users);

  SELECT pg_catalog.jsonb_agg(item ORDER BY (item->>'user_id')::UUID ASC)
  INTO v_canonical_splits
  FROM pg_catalog.jsonb_array_elements(v_normalized_items) AS item;

  -- 3. Hash normalized canonical payload & check/reserve idempotency
  v_endpoint := 'POST /api/groups/' || p_group_id::TEXT || '/expenses';
  v_request_hash := public.canonical_sha256(
    pg_catalog.jsonb_build_object(
      'endpoint', v_endpoint,
      'group_id', p_group_id,
      'description', v_description,
      'paid_by', p_paid_by,
      'amount_paise', p_amount_paise,
      'currency', v_currency::TEXT,
      'split_type', p_split_type,
      'splits', v_canonical_splits
    )::TEXT
  );

  -- 4. Replay completed response immediately if this retry already succeeded
  SELECT *
  INTO v_replayed, v_saved_status, v_saved_body
  FROM public.check_or_reserve_idempotency(
    v_caller_id,
    v_endpoint,
    p_idempotency_key,
    v_request_hash
  );

  IF v_replayed THEN
    RETURN pg_catalog.jsonb_build_object(
      'replayed', true,
      'status', v_saved_status,
      'body', v_saved_body
    );
  END IF;

  -- 5. Acquire unified group lock FIRST, then verify authorization & membership
  PERFORM public.lock_group_for_mutation(p_group_id);

  IF NOT public.is_group_member(p_group_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: Caller is not a member of this group.'
      USING ERRCODE = '42501';
  END IF;

  SELECT g.currency
  INTO v_group_currency
  FROM public.groups AS g
  WHERE g.id = p_group_id;

  IF v_currency IS DISTINCT FROM v_group_currency THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Expense currency (%) must match group currency (%).',
      v_currency, v_group_currency
      USING ERRCODE = '23514';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.group_members AS gm
    WHERE gm.group_id = p_group_id
      AND gm.user_id = p_paid_by
  ) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Payer must be a member of this group.'
      USING ERRCODE = '23514';
  END IF;

  SELECT pg_catalog.count(*)::INT
  INTO v_member_count
  FROM public.group_members AS gm
  WHERE gm.group_id = p_group_id
    AND gm.user_id = ANY(v_seen_users);

  IF v_member_count <> v_split_count THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: All split participants must be members of this group.'
      USING ERRCODE = '23514';
  END IF;

  -- 6. Compute authoritative integer paise splits (zero floating-point math)
  IF p_split_type = 'equal' THEN
    IF p_amount_paise < v_split_count THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: Split produces zero-paise share.'
        USING ERRCODE = '22023';
    END IF;

    v_base_paise := pg_catalog.div(p_amount_paise::NUMERIC, v_split_count::NUMERIC)::BIGINT;
    v_remainder_paise := pg_catalog.mod(p_amount_paise::NUMERIC, v_split_count::NUMERIC)::BIGINT;

    WITH ordered AS (
      SELECT
        (item->>'user_id')::UUID AS user_id,
        pg_catalog.row_number() OVER (ORDER BY (item->>'user_id')::UUID ASC) AS rn
      FROM pg_catalog.jsonb_array_elements(v_canonical_splits) AS item
    ),
    computed AS (
      SELECT
        o.user_id,
        (v_base_paise + CASE WHEN o.rn <= v_remainder_paise THEN 1 ELSE 0 END)::BIGINT AS amount_paise,
        NULL::INT AS percent_bps
      FROM ordered AS o
    )
    SELECT pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'user_id', c.user_id,
        'amount_paise', c.amount_paise,
        'percent_bps', c.percent_bps
      )
      ORDER BY c.user_id ASC
    )
    INTO v_computed_splits
    FROM computed AS c;

  ELSIF p_split_type = 'exact' THEN
    SELECT COALESCE(pg_catalog.sum((item->>'amount_paise')::NUMERIC), 0::NUMERIC)
    INTO v_total_amount_num
    FROM pg_catalog.jsonb_array_elements(v_canonical_splits) AS item;

    IF v_total_amount_num <> p_amount_paise::NUMERIC THEN
      RAISE EXCEPTION 'INVALID_SPLIT_TOTAL: Exact splits must add up to % paise, but got %.',
        p_amount_paise, v_total_amount_num
        USING ERRCODE = '23514';
    END IF;

    SELECT pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'user_id', (item->>'user_id')::UUID,
        'amount_paise', (item->>'amount_paise')::BIGINT,
        'percent_bps', NULL::INT
      )
      ORDER BY (item->>'user_id')::UUID ASC
    )
    INTO v_computed_splits
    FROM pg_catalog.jsonb_array_elements(v_canonical_splits) AS item;

  ELSE -- 'percent' (deterministic largest-remainder distribution)
    SELECT COALESCE(pg_catalog.sum((item->>'percent_bps')::NUMERIC), 0::NUMERIC)
    INTO v_total_bps_num
    FROM pg_catalog.jsonb_array_elements(v_canonical_splits) AS item;

    IF v_total_bps_num <> 10000::NUMERIC THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: Percent splits must sum to 10000 basis points, but got %.',
        v_total_bps_num
        USING ERRCODE = '22023';
    END IF;

    WITH raw_shares AS (
      SELECT
        (item->>'user_id')::UUID AS user_id,
        (item->>'percent_bps')::INT AS percent_bps,
        pg_catalog.div(p_amount_paise::NUMERIC * (item->>'percent_bps')::NUMERIC, 10000::NUMERIC) AS floor_share,
        pg_catalog.mod(p_amount_paise::NUMERIC * (item->>'percent_bps')::NUMERIC, 10000::NUMERIC) AS rem_num
      FROM pg_catalog.jsonb_array_elements(v_canonical_splits) AS item
    ),
    leftover AS (
      SELECT (p_amount_paise::NUMERIC - pg_catalog.sum(rs.floor_share))::BIGINT AS rem_paise
      FROM raw_shares AS rs
    ),
    ranked AS (
      SELECT
        rs.user_id,
        rs.percent_bps,
        rs.floor_share,
        pg_catalog.row_number() OVER (ORDER BY rs.rem_num DESC, rs.user_id ASC) AS rn,
        l.rem_paise
      FROM raw_shares AS rs
      CROSS JOIN leftover AS l
    ),
    computed AS (
      SELECT
        r.user_id,
        (r.floor_share + CASE WHEN r.rn <= r.rem_paise THEN 1::NUMERIC ELSE 0::NUMERIC END)::BIGINT AS amount_paise,
        r.percent_bps
      FROM ranked AS r
    )
    SELECT
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'user_id', c.user_id,
          'amount_paise', c.amount_paise,
          'percent_bps', c.percent_bps
        )
        ORDER BY c.user_id ASC
      ),
      pg_catalog.bool_or(c.amount_paise <= 0)
    INTO v_computed_splits, v_has_zero_share
    FROM computed AS c;

    IF COALESCE(v_has_zero_share, true) THEN
      RAISE EXCEPTION 'VALIDATION_ERROR: Split produces zero-paise share.'
        USING ERRCODE = '22023';
    END IF;
  END IF;

  -- 7. Insert expense + all computed splits (deferred trigger re-checks at COMMIT)
  INSERT INTO public.expenses (
    group_id,
    paid_by,
    description,
    amount_paise,
    currency,
    split_type,
    status,
    created_by,
    created_at
  )
  VALUES (
    p_group_id,
    p_paid_by,
    v_description,
    p_amount_paise,
    v_group_currency,
    p_split_type,
    'active',
    v_caller_id,
    pg_catalog.now()
  )
  RETURNING *
  INTO v_expense;

  WITH inserted_splits AS (
    INSERT INTO public.expense_splits (
      expense_id,
      group_id,
      user_id,
      amount_paise,
      percent_bps
    )
    SELECT
      v_expense.id,
      p_group_id,
      (item->>'user_id')::UUID,
      (item->>'amount_paise')::BIGINT,
      CASE
        WHEN pg_catalog.jsonb_typeof(item->'percent_bps') = 'null' THEN NULL::INT
        ELSE (item->>'percent_bps')::INT
      END
    FROM pg_catalog.jsonb_array_elements(v_computed_splits) AS item
    ORDER BY (item->>'user_id')::UUID ASC
    RETURNING *
  )
  SELECT pg_catalog.jsonb_agg(
    pg_catalog.to_jsonb(ins)
    ORDER BY ins.user_id ASC
  )
  INTO v_splits_json
  FROM inserted_splits AS ins;

  -- 8. Finalize idempotency ticket inside the same transaction
  v_body := pg_catalog.jsonb_build_object(
    'expense', pg_catalog.to_jsonb(v_expense),
    'splits', v_splits_json
  );

  PERFORM public.finalize_idempotency(
    v_caller_id,
    v_endpoint,
    p_idempotency_key,
    201,
    v_body
  );

  RETURN pg_catalog.jsonb_build_object(
    'replayed', false,
    'status', 201,
    'body', v_body
  );
END;
$$;

-- 6C. Record Settlement Atomically (idempotent + unified group lock)
CREATE OR REPLACE FUNCTION public.record_settlement_atomic(
  p_group_id UUID,
  p_idempotency_key UUID,
  p_from_user_id UUID,
  p_to_user_id UUID,
  p_amount_paise BIGINT,
  p_currency CHAR(3),
  p_note TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_group_currency CHAR(3);
  v_endpoint TEXT;
  v_request_hash TEXT;
  v_replayed BOOLEAN;
  v_saved_status INT;
  v_saved_body JSONB;
  v_member_count INT;
  v_from_net NUMERIC;
  v_to_net NUMERIC;
  v_settlement public.settlements;
  v_body JSONB;
BEGIN
  -- 1. Require authenticated caller & validate inputs
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.'
      USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Group ID is required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'MISSING_IDEMPOTENCY_KEY: Idempotency-Key header (UUID) is required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_amount_paise IS NULL OR p_amount_paise < 1 OR p_amount_paise > 999999999999 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: amount_paise must be an integer between 1 and 999999999999.'
      USING ERRCODE = '22023';
  END IF;

  IF p_from_user_id IS NULL OR p_to_user_id IS NULL OR p_from_user_id = p_to_user_id THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Payer and recipient must be two distinct users.'
      USING ERRCODE = '22023';
  END IF;

  IF p_currency IS NULL OR p_currency::TEXT NOT IN ('INR', 'USD', 'EUR', 'GBP') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Currency must be one of INR, USD, EUR, or GBP.'
      USING ERRCODE = '22023';
  END IF;

  IF p_note IS NOT NULL AND pg_catalog.char_length(p_note) > 120 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Note must be 120 characters or fewer.'
      USING ERRCODE = '22023';
  END IF;

  -- 2. Check/reserve scoped idempotency record
  v_endpoint := 'POST /api/groups/' || p_group_id::TEXT || '/settlements';
  v_request_hash := public.canonical_sha256(
    pg_catalog.jsonb_build_object(
      'endpoint', v_endpoint,
      'group_id', p_group_id,
      'from_user_id', p_from_user_id,
      'to_user_id', p_to_user_id,
      'amount_paise', p_amount_paise,
      'currency', p_currency::TEXT,
      'note', p_note
    )::TEXT
  );

  SELECT *
  INTO v_replayed, v_saved_status, v_saved_body
  FROM public.check_or_reserve_idempotency(
    v_caller_id,
    v_endpoint,
    p_idempotency_key,
    v_request_hash
  );

  IF v_replayed THEN
    RETURN pg_catalog.jsonb_build_object(
      'replayed', true,
      'status', v_saved_status,
      'body', v_saved_body
    );
  END IF;

  -- 3. Acquire unified group lock FIRST, then re-verify auth, currency & members
  PERFORM public.lock_group_for_mutation(p_group_id);

  IF NOT public.is_group_member(p_group_id)
     OR (
       v_caller_id <> p_from_user_id
       AND v_caller_id <> p_to_user_id
       AND NOT public.is_group_admin(p_group_id)
     ) THEN
    RAISE EXCEPTION 'FORBIDDEN: Caller must be a participant or group admin in this group.'
      USING ERRCODE = '42501';
  END IF;

  SELECT g.currency
  INTO v_group_currency
  FROM public.groups AS g
  WHERE g.id = p_group_id;

  IF p_currency IS DISTINCT FROM v_group_currency THEN
    RAISE EXCEPTION 'SETTLEMENT_CURRENCY_MISMATCH: Settlement currency must match group currency (%).',
      v_group_currency
      USING ERRCODE = '23514';
  END IF;

  SELECT pg_catalog.count(*)::INT
  INTO v_member_count
  FROM public.group_members AS gm
  WHERE gm.group_id = p_group_id
    AND gm.user_id IN (p_from_user_id, p_to_user_id);

  IF v_member_count <> 2 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Both users must be members of this group.'
      USING ERRCODE = '23514';
  END IF;

  -- 4. Compute live net balances under lock using NUMERIC intermediates
  --    net = paid - owed + settlements_sent - settlements_received
  SELECT
    COALESCE((
      SELECT pg_catalog.sum(e.amount_paise::NUMERIC)
      FROM public.expenses AS e
      WHERE e.group_id = p_group_id
        AND e.paid_by = p_from_user_id
        AND e.status = 'active'
        AND e.deleted_at IS NULL
    ), 0::NUMERIC)
    - COALESCE((
      SELECT pg_catalog.sum(es.amount_paise::NUMERIC)
      FROM public.expense_splits AS es
      INNER JOIN public.expenses AS e
        ON e.id = es.expense_id AND e.group_id = es.group_id
      WHERE e.group_id = p_group_id
        AND es.user_id = p_from_user_id
        AND e.status = 'active'
        AND e.deleted_at IS NULL
    ), 0::NUMERIC)
    + COALESCE((
      SELECT pg_catalog.sum(s.amount_paise::NUMERIC)
      FROM public.settlements AS s
      WHERE s.group_id = p_group_id
        AND s.from_user_id = p_from_user_id
        AND s.status = 'active'
    ), 0::NUMERIC)
    - COALESCE((
      SELECT pg_catalog.sum(s.amount_paise::NUMERIC)
      FROM public.settlements AS s
      WHERE s.group_id = p_group_id
        AND s.to_user_id = p_from_user_id
        AND s.status = 'active'
    ), 0::NUMERIC)
  INTO v_from_net;

  SELECT
    COALESCE((
      SELECT pg_catalog.sum(e.amount_paise::NUMERIC)
      FROM public.expenses AS e
      WHERE e.group_id = p_group_id
        AND e.paid_by = p_to_user_id
        AND e.status = 'active'
        AND e.deleted_at IS NULL
    ), 0::NUMERIC)
    - COALESCE((
      SELECT pg_catalog.sum(es.amount_paise::NUMERIC)
      FROM public.expense_splits AS es
      INNER JOIN public.expenses AS e
        ON e.id = es.expense_id AND e.group_id = es.group_id
      WHERE e.group_id = p_group_id
        AND es.user_id = p_to_user_id
        AND e.status = 'active'
        AND e.deleted_at IS NULL
    ), 0::NUMERIC)
    + COALESCE((
      SELECT pg_catalog.sum(s.amount_paise::NUMERIC)
      FROM public.settlements AS s
      WHERE s.group_id = p_group_id
        AND s.from_user_id = p_to_user_id
        AND s.status = 'active'
    ), 0::NUMERIC)
    - COALESCE((
      SELECT pg_catalog.sum(s.amount_paise::NUMERIC)
      FROM public.settlements AS s
      WHERE s.group_id = p_group_id
        AND s.to_user_id = p_to_user_id
        AND s.status = 'active'
    ), 0::NUMERIC)
  INTO v_to_net;

  -- 5. Enforce live debt invariants
  IF v_from_net >= 0 THEN
    RAISE EXCEPTION 'SETTLEMENT_NOT_OWED: Payer currently does not owe money in this group.'
      USING ERRCODE = '23514';
  END IF;

  IF v_to_net <= 0 THEN
    RAISE EXCEPTION 'SETTLEMENT_NOT_DUE: Recipient is not owed money in this group.'
      USING ERRCODE = '23514';
  END IF;

  IF p_amount_paise::NUMERIC > (-v_from_net) OR p_amount_paise::NUMERIC > v_to_net THEN
    RAISE EXCEPTION 'SETTLEMENT_EXCEEDS_DEBT: Settlement amount exceeds current outstanding balance.'
      USING ERRCODE = '23514';
  END IF;

  -- 6. Insert settlement & finalize idempotency ticket atomically
  INSERT INTO public.settlements (
    group_id,
    from_user_id,
    to_user_id,
    amount_paise,
    currency,
    note,
    status,
    created_by,
    created_at
  )
  VALUES (
    p_group_id,
    p_from_user_id,
    p_to_user_id,
    p_amount_paise,
    v_group_currency,
    p_note,
    'active',
    v_caller_id,
    pg_catalog.now()
  )
  RETURNING *
  INTO v_settlement;

  v_body := pg_catalog.jsonb_build_object(
    'settlement', pg_catalog.to_jsonb(v_settlement)
  );

  PERFORM public.finalize_idempotency(
    v_caller_id,
    v_endpoint,
    p_idempotency_key,
    201,
    v_body
  );

  RETURN pg_catalog.jsonb_build_object(
    'replayed', false,
    'status', 201,
    'body', v_body
  );
END;
$$;

-- 6D. Reverse Expense Atomically (audit trail + idempotency + unified lock)
CREATE OR REPLACE FUNCTION public.reverse_expense_atomic(
  p_group_id UUID,
  p_expense_id UUID,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_endpoint TEXT;
  v_request_hash TEXT;
  v_replayed BOOLEAN;
  v_saved_status INT;
  v_saved_body JSONB;
  v_expense public.expenses;
  v_now TIMESTAMPTZ;
  v_body JSONB;
BEGIN
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.'
      USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NULL OR p_expense_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Group ID and Expense ID are required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'MISSING_IDEMPOTENCY_KEY: Idempotency-Key header (UUID) is required.'
      USING ERRCODE = '22023';
  END IF;

  v_endpoint := 'POST /api/groups/' || p_group_id::TEXT || '/expenses/' || p_expense_id::TEXT || '/reverse';
  v_request_hash := public.canonical_sha256(
    pg_catalog.jsonb_build_object(
      'endpoint', v_endpoint,
      'group_id', p_group_id,
      'expense_id', p_expense_id
    )::TEXT
  );

  SELECT *
  INTO v_replayed, v_saved_status, v_saved_body
  FROM public.check_or_reserve_idempotency(
    v_caller_id,
    v_endpoint,
    p_idempotency_key,
    v_request_hash
  );

  IF v_replayed THEN
    RETURN pg_catalog.jsonb_build_object(
      'replayed', true,
      'status', v_saved_status,
      'body', v_saved_body
    );
  END IF;

  PERFORM public.lock_group_for_mutation(p_group_id);

  IF NOT public.is_group_member(p_group_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: Caller is not a member of this group.'
      USING ERRCODE = '42501';
  END IF;

  SELECT e.*
  INTO v_expense
  FROM public.expenses AS e
  WHERE e.id = p_expense_id
    AND e.group_id = p_group_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: Expense not found in this group.'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_expense.created_by <> v_caller_id AND NOT public.is_group_admin(p_group_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: Only the expense creator or a group admin can reverse this expense.'
      USING ERRCODE = '42501';
  END IF;

  IF v_expense.status = 'reversed' THEN
    RAISE EXCEPTION 'ALREADY_REVERSED: Expense has already been reversed.'
      USING ERRCODE = '23514';
  END IF;

  v_now := pg_catalog.now();

  UPDATE public.expenses AS e
  SET
    status = 'reversed',
    deleted_at = v_now,
    reversed_by = v_caller_id,
    reversed_at = v_now
  WHERE e.id = p_expense_id
    AND e.group_id = p_group_id
  RETURNING *
  INTO v_expense;

  v_body := pg_catalog.jsonb_build_object(
    'reversed_expense', pg_catalog.to_jsonb(v_expense),
    'reversed_at', v_now
  );

  PERFORM public.finalize_idempotency(
    v_caller_id,
    v_endpoint,
    p_idempotency_key,
    200,
    v_body
  );

  RETURN pg_catalog.jsonb_build_object(
    'replayed', false,
    'status', 200,
    'body', v_body
  );
END;
$$;

-- 6E. Reverse Settlement Atomically (audit trail + idempotency + unified lock)
CREATE OR REPLACE FUNCTION public.reverse_settlement_atomic(
  p_group_id UUID,
  p_settlement_id UUID,
  p_idempotency_key UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_endpoint TEXT;
  v_request_hash TEXT;
  v_replayed BOOLEAN;
  v_saved_status INT;
  v_saved_body JSONB;
  v_settlement public.settlements;
  v_now TIMESTAMPTZ;
  v_body JSONB;
BEGIN
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.'
      USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NULL OR p_settlement_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Group ID and Settlement ID are required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'MISSING_IDEMPOTENCY_KEY: Idempotency-Key header (UUID) is required.'
      USING ERRCODE = '22023';
  END IF;

  v_endpoint := 'POST /api/groups/' || p_group_id::TEXT || '/settlements/' || p_settlement_id::TEXT || '/reverse';
  v_request_hash := public.canonical_sha256(
    pg_catalog.jsonb_build_object(
      'endpoint', v_endpoint,
      'group_id', p_group_id,
      'settlement_id', p_settlement_id
    )::TEXT
  );

  SELECT *
  INTO v_replayed, v_saved_status, v_saved_body
  FROM public.check_or_reserve_idempotency(
    v_caller_id,
    v_endpoint,
    p_idempotency_key,
    v_request_hash
  );

  IF v_replayed THEN
    RETURN pg_catalog.jsonb_build_object(
      'replayed', true,
      'status', v_saved_status,
      'body', v_saved_body
    );
  END IF;

  PERFORM public.lock_group_for_mutation(p_group_id);

  IF NOT public.is_group_member(p_group_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: Caller is not a member of this group.'
      USING ERRCODE = '42501';
  END IF;

  SELECT s.*
  INTO v_settlement
  FROM public.settlements AS s
  WHERE s.id = p_settlement_id
    AND s.group_id = p_group_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: Settlement not found in this group.'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_settlement.created_by <> v_caller_id AND NOT public.is_group_admin(p_group_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: Only the settlement creator or a group admin can reverse this settlement.'
      USING ERRCODE = '42501';
  END IF;

  IF v_settlement.status = 'reversed' THEN
    RAISE EXCEPTION 'ALREADY_REVERSED: Settlement has already been reversed.'
      USING ERRCODE = '23514';
  END IF;

  v_now := pg_catalog.now();

  UPDATE public.settlements AS s
  SET
    status = 'reversed',
    reversed_by = v_caller_id,
    reversed_at = v_now
  WHERE s.id = p_settlement_id
    AND s.group_id = p_group_id
  RETURNING *
  INTO v_settlement;

  v_body := pg_catalog.jsonb_build_object(
    'reversed_settlement', pg_catalog.to_jsonb(v_settlement),
    'reversed_at', v_now
  );

  PERFORM public.finalize_idempotency(
    v_caller_id,
    v_endpoint,
    p_idempotency_key,
    200,
    v_body
  );

  RETURN pg_catalog.jsonb_build_object(
    'replayed', false,
    'status', 200,
    'body', v_body
  );
END;
$$;

-- 6F. Membership RPCs (unified group lock + last-admin protection)
CREATE OR REPLACE FUNCTION public.add_group_member_atomic(
  p_group_id UUID,
  p_user_id UUID,
  p_role TEXT DEFAULT 'member'
)
RETURNS public.group_members
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_member public.group_members;
BEGIN
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.'
      USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Group ID and User ID are required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_role IS NULL OR p_role NOT IN ('admin', 'member') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Role must be admin or member.'
      USING ERRCODE = '22023';
  END IF;

  PERFORM public.lock_group_for_mutation(p_group_id);

  IF NOT public.is_group_admin(p_group_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: Only a group admin can add members.'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.users AS u
    WHERE u.id = p_user_id
  ) THEN
    RAISE EXCEPTION 'NOT_FOUND: User does not exist.'
      USING ERRCODE = 'P0002';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.group_members AS gm
    WHERE gm.group_id = p_group_id
      AND gm.user_id = p_user_id
  ) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: User is already a member of this group.'
      USING ERRCODE = '23505';
  END IF;

  INSERT INTO public.group_members (group_id, user_id, role, joined_at)
  VALUES (p_group_id, p_user_id, p_role, pg_catalog.now())
  RETURNING *
  INTO v_member;

  RETURN v_member;
END;
$$;

CREATE OR REPLACE FUNCTION public.update_group_member_role_atomic(
  p_group_id UUID,
  p_user_id UUID,
  p_role TEXT
)
RETURNS public.group_members
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_member public.group_members;
  v_admin_count INT;
BEGIN
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.'
      USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Group ID and User ID are required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_role IS NULL OR p_role NOT IN ('admin', 'member') THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Role must be admin or member.'
      USING ERRCODE = '22023';
  END IF;

  PERFORM public.lock_group_for_mutation(p_group_id);

  IF NOT public.is_group_admin(p_group_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: Only a group admin can change member roles.'
      USING ERRCODE = '42501';
  END IF;

  SELECT gm.*
  INTO v_member
  FROM public.group_members AS gm
  WHERE gm.group_id = p_group_id
    AND gm.user_id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: Member not found in this group.'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_member.role = 'admin' AND p_role = 'member' THEN
    SELECT pg_catalog.count(*)::INT
    INTO v_admin_count
    FROM public.group_members AS gm
    WHERE gm.group_id = p_group_id
      AND gm.role = 'admin';

    IF v_admin_count <= 1 THEN
      RAISE EXCEPTION 'LAST_ADMIN_REQUIRED: A group must keep at least one admin.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  UPDATE public.group_members AS gm
  SET role = p_role
  WHERE gm.group_id = p_group_id
    AND gm.user_id = p_user_id
  RETURNING *
  INTO v_member;

  RETURN v_member;
END;
$$;

CREATE OR REPLACE FUNCTION public.remove_group_member_atomic(
  p_group_id UUID,
  p_user_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_member public.group_members;
  v_admin_count INT;
BEGIN
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.'
      USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NULL OR p_user_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Group ID and User ID are required.'
      USING ERRCODE = '22023';
  END IF;

  PERFORM public.lock_group_for_mutation(p_group_id);

  IF NOT public.is_group_member(p_group_id)
     OR (v_caller_id <> p_user_id AND NOT public.is_group_admin(p_group_id)) THEN
    RAISE EXCEPTION 'FORBIDDEN: Only a group admin or the leaving member can remove this membership.'
      USING ERRCODE = '42501';
  END IF;

  SELECT gm.*
  INTO v_member
  FROM public.group_members AS gm
  WHERE gm.group_id = p_group_id
    AND gm.user_id = p_user_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'NOT_FOUND: Member not found in this group.'
      USING ERRCODE = 'P0002';
  END IF;

  IF v_member.role = 'admin' THEN
    SELECT pg_catalog.count(*)::INT
    INTO v_admin_count
    FROM public.group_members AS gm
    WHERE gm.group_id = p_group_id
      AND gm.role = 'admin';

    IF v_admin_count <= 1 THEN
      RAISE EXCEPTION 'LAST_ADMIN_REQUIRED: A group must keep at least one admin.'
        USING ERRCODE = '23514';
    END IF;
  END IF;

  -- ON DELETE RESTRICT composite FKs on expenses/expense_splits/settlements
  -- automatically block deleting any member referenced by financial history.
  DELETE FROM public.group_members AS gm
  WHERE gm.group_id = p_group_id
    AND gm.user_id = p_user_id;

  RETURN true;
END;
$$;

-- 6G. Privacy-Safe Group Member Profile Reader (explicitly omits email)
CREATE OR REPLACE FUNCTION public.get_group_member_profiles(p_group_id UUID)
RETURNS TABLE (
  user_id UUID,
  display_name TEXT,
  upi_id TEXT,
  role TEXT,
  joined_at TIMESTAMPTZ
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.'
      USING ERRCODE = '42501';
  END IF;

  IF p_group_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Group ID is required.'
      USING ERRCODE = '22023';
  END IF;

  IF NOT public.is_group_member(p_group_id) THEN
    RAISE EXCEPTION 'FORBIDDEN: Group is not accessible.'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT
    gm.user_id,
    u.display_name,
    u.upi_id,
    gm.role,
    gm.joined_at
  FROM public.group_members AS gm
  INNER JOIN public.users AS u
    ON u.id = gm.user_id
  WHERE gm.group_id = p_group_id
  ORDER BY gm.joined_at ASC, gm.user_id ASC;
END;
$$;

-- Grant EXECUTE ONLY to authenticated (all RPCs require real auth.uid())
REVOKE EXECUTE ON FUNCTION
  public.create_group_atomic(TEXT, CHAR(3)),
  public.create_expense_atomic(UUID, UUID, TEXT, UUID, BIGINT, CHAR(3), TEXT, JSONB),
  public.record_settlement_atomic(UUID, UUID, UUID, UUID, BIGINT, CHAR(3), TEXT),
  public.reverse_expense_atomic(UUID, UUID, UUID),
  public.reverse_settlement_atomic(UUID, UUID, UUID),
  public.add_group_member_atomic(UUID, UUID, TEXT),
  public.update_group_member_role_atomic(UUID, UUID, TEXT),
  public.remove_group_member_atomic(UUID, UUID),
  public.get_group_member_profiles(UUID)
FROM PUBLIC, anon, service_role;

GRANT EXECUTE ON FUNCTION
  public.create_group_atomic(TEXT, CHAR(3)),
  public.create_expense_atomic(UUID, UUID, TEXT, UUID, BIGINT, CHAR(3), TEXT, JSONB),
  public.record_settlement_atomic(UUID, UUID, UUID, UUID, BIGINT, CHAR(3), TEXT),
  public.reverse_expense_atomic(UUID, UUID, UUID),
  public.reverse_settlement_atomic(UUID, UUID, UUID),
  public.add_group_member_atomic(UUID, UUID, TEXT),
  public.update_group_member_role_atomic(UUID, UUID, TEXT),
  public.remove_group_member_atomic(UUID, UUID),
  public.get_group_member_profiles(UUID)
TO authenticated;

COMMIT;