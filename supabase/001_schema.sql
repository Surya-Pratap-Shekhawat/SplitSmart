-- ============================================================================
-- SplitSmart — Initial Postgres Schema Migration (supabase/001_schema.sql)
-- Matches docs/CONTRACT.md (v1) exactly.
--
-- Protects money math (BIGINT paise only), audit history (no hard deletes,
-- immutability triggers), least-privilege table grants, Row Level Security
-- (RLS) on all 7 tables, and deadlock-safe atomic settlement recording.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. CORE TABLES & INTEGRITY CONSTRAINTS
-- Enforces whole-paise money, valid uppercase ISO currencies, allowed status
-- values, and composite foreign keys proving participants belong to the group.
-- ============================================================================

CREATE TABLE public.users (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 80),
  email TEXT NOT NULL UNIQUE,
  upi_id TEXT NULL CHECK (upi_id IS NULL OR upi_id ~ '^[a-zA-Z0-9._-]{2,}@[a-zA-Z]{2,}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE public.groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 2 AND 80),
  currency CHAR(3) NOT NULL DEFAULT 'INR' CHECK (currency ~ '^[A-Z]{3}$'),
  created_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE public.group_members (
  group_id UUID NOT NULL REFERENCES public.groups(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (group_id, user_id)
);

CREATE TABLE public.expenses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES public.groups(id) ON DELETE RESTRICT,
  paid_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  description TEXT NOT NULL CHECK (char_length(btrim(description)) BETWEEN 1 AND 120),
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
  currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  split_type TEXT NOT NULL CHECK (split_type IN ('equal', 'exact', 'percent')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reversed')),
  reversal_of_id UUID NULL REFERENCES public.expenses(id) ON DELETE RESTRICT,
  created_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at TIMESTAMPTZ NULL,
  CONSTRAINT expenses_paid_by_member_fk
    FOREIGN KEY (group_id, paid_by)
    REFERENCES public.group_members(group_id, user_id)
    ON DELETE RESTRICT,
  CONSTRAINT expenses_created_by_member_fk
    FOREIGN KEY (group_id, created_by)
    REFERENCES public.group_members(group_id, user_id)
    ON DELETE RESTRICT,
  CONSTRAINT expenses_no_self_reversal_chk
    CHECK (reversal_of_id IS NULL OR reversal_of_id <> id),
  CONSTRAINT expenses_status_deleted_at_chk
    CHECK ((status = 'active' AND deleted_at IS NULL) OR status = 'reversed')
);

CREATE TABLE public.expense_splits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  expense_id UUID NOT NULL REFERENCES public.expenses(id) ON DELETE RESTRICT,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
  percent_bps INT NULL CHECK (percent_bps IS NULL OR (percent_bps > 0 AND percent_bps <= 10000)),
  CONSTRAINT expense_splits_expense_user_key UNIQUE (expense_id, user_id)
);

CREATE TABLE public.settlements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  group_id UUID NOT NULL REFERENCES public.groups(id) ON DELETE RESTRICT,
  from_user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  to_user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  amount_paise BIGINT NOT NULL CHECK (amount_paise > 0),
  currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  note TEXT NULL CHECK (note IS NULL OR char_length(note) <= 120),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'reversed')),
  reversal_of_id UUID NULL REFERENCES public.settlements(id) ON DELETE RESTRICT,
  created_by UUID NOT NULL REFERENCES public.users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT settlements_distinct_users_chk
    CHECK (from_user_id <> to_user_id),
  CONSTRAINT settlements_no_self_reversal_chk
    CHECK (reversal_of_id IS NULL OR reversal_of_id <> id),
  CONSTRAINT settlements_from_user_member_fk
    FOREIGN KEY (group_id, from_user_id)
    REFERENCES public.group_members(group_id, user_id)
    ON DELETE RESTRICT,
  CONSTRAINT settlements_to_user_member_fk
    FOREIGN KEY (group_id, to_user_id)
    REFERENCES public.group_members(group_id, user_id)
    ON DELETE RESTRICT,
  CONSTRAINT settlements_created_by_member_fk
    FOREIGN KEY (group_id, created_by)
    REFERENCES public.group_members(group_id, user_id)
    ON DELETE RESTRICT
);

CREATE TABLE public.idempotency_keys (
  key UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL CHECK (btrim(endpoint) <> ''),
  request_hash TEXT NOT NULL CHECK (btrim(request_hash) <> ''),
  status TEXT NOT NULL CHECK (status IN ('in_progress', 'completed')),
  response_status INT NULL,
  response_body JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT idempotency_keys_expiry_chk
    CHECK (expires_at > created_at),
  CONSTRAINT idempotency_keys_status_response_chk
    CHECK (
      (status = 'in_progress' AND response_status IS NULL)
      OR (status = 'completed' AND response_status IS NOT NULL)
    )
);

-- ============================================================================
-- 2. TARGETED INDEXES (NO DUPLICATES OF PK / UNIQUE INDEXES)
-- Speeds up membership checks, activity timelines, live balance queries,
-- and idempotency cleanup without wasting write overhead on duplicate keys.
-- ============================================================================

CREATE INDEX idx_group_members_user_id
  ON public.group_members (user_id);

CREATE INDEX idx_expenses_group_created_at
  ON public.expenses (group_id, created_at DESC);

CREATE INDEX idx_expenses_group_active
  ON public.expenses (group_id)
  WHERE status = 'active' AND deleted_at IS NULL;

CREATE INDEX idx_expenses_paid_by
  ON public.expenses (paid_by);

CREATE INDEX idx_expense_splits_user_id
  ON public.expense_splits (user_id);

CREATE INDEX idx_settlements_group_created_at
  ON public.settlements (group_id, created_at DESC);

CREATE INDEX idx_settlements_group_active
  ON public.settlements (group_id)
  WHERE status = 'active';

CREATE INDEX idx_settlements_from_user_id
  ON public.settlements (from_user_id);

CREATE INDEX idx_settlements_to_user_id
  ON public.settlements (to_user_id);

CREATE INDEX idx_idempotency_keys_user_expires_at
  ON public.idempotency_keys (user_id, expires_at);

-- ============================================================================
-- 3. AUTOMATION & IMMUTABILITY TRIGGERS
-- Keeps auth signups and group creators in sync automatically, verifies split
-- membership and currency alignment, and locks historical ledger records.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.handle_new_auth_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_display_name TEXT;
BEGIN
  v_display_name := left(
    COALESCE(
      NULLIF(btrim(NEW.raw_user_meta_data->>'display_name'), ''),
      NULLIF(btrim(split_part(COALESCE(NEW.email, ''), '@', 1)), ''),
      'Member'
    ),
    80
  );
  v_display_name := COALESCE(NULLIF(btrim(v_display_name), ''), 'Member');

  INSERT INTO public.users (id, display_name, email)
  VALUES (NEW.id, v_display_name, NEW.email)
  ON CONFLICT (id) DO NOTHING;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_auth_user();

CREATE OR REPLACE FUNCTION public.handle_new_group_admin()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.group_members (group_id, user_id, role)
  VALUES (NEW.id, NEW.created_by, 'admin')
  ON CONFLICT (group_id, user_id) DO NOTHING;

  RETURN NEW;
END;
$$;

CREATE TRIGGER on_group_created_add_admin
  AFTER INSERT ON public.groups
  FOR EACH ROW
  EXECUTE FUNCTION public.handle_new_group_admin();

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

  IF NOT EXISTS (
    SELECT 1
    FROM public.group_members AS gm
    WHERE gm.group_id = v_group_id
      AND gm.user_id = NEW.user_id
  ) THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Split participant must be a member of the expense group.'
      USING ERRCODE = '23514';
  END IF;

  IF v_split_type = 'percent' AND NEW.percent_bps IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: percent_bps is required when split_type is percent.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_verify_expense_split_member
  BEFORE INSERT ON public.expense_splits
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

  IF NEW.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: New expenses cannot have deleted_at set.'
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

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_enforce_new_expense_active
  BEFORE INSERT ON public.expenses
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_new_expense_active();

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
    RAISE EXCEPTION 'IMMUTABLE_EXPENSE: Only status (active -> reversed) and deleted_at may be updated on expenses.'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'reversed' AND NEW.status = 'active' THEN
    RAISE EXCEPTION 'IMMUTABLE_EXPENSE: Reversed expenses cannot be transitioned back to active.'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'reversed' AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'IMMUTABLE_EXPENSE: Cannot modify deleted_at on an already reversed expense.'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'active' AND NEW.status = 'active' AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
    RAISE EXCEPTION 'IMMUTABLE_EXPENSE: deleted_at may only be set when reversing an expense.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_protect_expense_immutability
  BEFORE UPDATE ON public.expenses
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_expense_immutability();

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
    RAISE EXCEPTION 'IMMUTABLE_SETTLEMENT: Only status (active -> reversed) may be updated on settlements.'
      USING ERRCODE = '23514';
  END IF;

  IF OLD.status = 'reversed' AND NEW.status = 'active' THEN
    RAISE EXCEPTION 'IMMUTABLE_SETTLEMENT: Reversed settlements cannot be transitioned back to active.'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_protect_settlement_immutability
  BEFORE UPDATE ON public.settlements
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_settlement_immutability();

REVOKE EXECUTE ON FUNCTION
  public.handle_new_auth_user(),
  public.handle_new_group_admin(),
  public.verify_expense_split_member(),
  public.enforce_new_expense_active(),
  public.protect_expense_immutability(),
  public.protect_settlement_immutability()
FROM PUBLIC, anon, authenticated;

-- ============================================================================
-- 4. RLS HELPER FUNCTIONS
-- Run as definer to inspect group_members without triggering recursive RLS
-- lookups, locked to an empty search_path with schema-qualified references.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.is_group_member(target_group_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.group_members AS gm
    WHERE gm.group_id = target_group_id
      AND gm.user_id = (SELECT auth.uid())
  );
$$;

CREATE OR REPLACE FUNCTION public.is_group_admin(target_group_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.group_members AS gm
    WHERE gm.group_id = target_group_id
      AND gm.user_id = (SELECT auth.uid())
      AND gm.role = 'admin'
  );
$$;

CREATE OR REPLACE FUNCTION public.shares_group_with(target_user_id UUID)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.group_members AS gm_self
    INNER JOIN public.group_members AS gm_other
      ON gm_other.group_id = gm_self.group_id
    WHERE gm_self.user_id = (SELECT auth.uid())
      AND gm_other.user_id = target_user_id
  );
$$;

REVOKE EXECUTE ON FUNCTION
  public.is_group_member(UUID),
  public.is_group_admin(UUID),
  public.shares_group_with(UUID)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
  public.is_group_member(UUID),
  public.is_group_admin(UUID),
  public.shares_group_with(UUID)
TO authenticated, service_role;

-- ============================================================================
-- 5. EXPLICIT FRONT-DOOR PERMISSIONS (GRANTS & REVOKES)
-- Supabase projects with auto-grant off start locked. Revokes everything
-- first, removes destructive grants even on service_role, and restricts
-- authenticated updates down to exact safe columns.
-- ============================================================================

REVOKE ALL ON TABLE
  public.users,
  public.groups,
  public.group_members,
  public.expenses,
  public.expense_splits,
  public.settlements,
  public.idempotency_keys
FROM PUBLIC, anon, authenticated;

REVOKE DELETE, TRUNCATE ON TABLE
  public.expenses,
  public.expense_splits,
  public.settlements
FROM service_role;

-- service_role (bypasses RLS, still requires table grants)
GRANT SELECT, UPDATE ON TABLE public.users TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.groups TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.group_members TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.expenses TO service_role;
GRANT SELECT, INSERT ON TABLE public.expense_splits TO service_role;
GRANT SELECT, INSERT, UPDATE ON TABLE public.settlements TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.idempotency_keys TO service_role;

-- authenticated (least-privilege; table-level and column-level grants split)
GRANT SELECT ON TABLE public.users TO authenticated;
GRANT UPDATE (display_name, upi_id) ON TABLE public.users TO authenticated;

GRANT SELECT, INSERT ON TABLE public.groups TO authenticated;
GRANT UPDATE (name) ON TABLE public.groups TO authenticated;

GRANT SELECT, INSERT, DELETE ON TABLE public.group_members TO authenticated;
GRANT UPDATE (role) ON TABLE public.group_members TO authenticated;

GRANT SELECT, INSERT ON TABLE public.expenses TO authenticated;
GRANT UPDATE (status, deleted_at) ON TABLE public.expenses TO authenticated;

GRANT SELECT, INSERT ON TABLE public.expense_splits TO authenticated;

-- No direct INSERT or DELETE on settlements: all new repayments must run
-- through public.record_settlement_atomic() under sorted row locks.
GRANT SELECT ON TABLE public.settlements TO authenticated;
GRANT UPDATE (status) ON TABLE public.settlements TO authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.idempotency_keys TO authenticated;

-- ============================================================================
-- 6. ROW LEVEL SECURITY (APARTMENT-DOOR PRIVACY LOCKS)
-- Ensures signed-out callers get zero access and authenticated users can only
-- read or write data belonging to their own profile or groups.
-- ============================================================================

ALTER TABLE public.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.groups ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.expenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.expense_splits ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.settlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.idempotency_keys ENABLE ROW LEVEL SECURITY;

-- users
CREATE POLICY users_select_self_or_shared_group
  ON public.users
  FOR SELECT
  TO authenticated
  USING (
    id = (SELECT auth.uid())
    OR public.shares_group_with(id)
  );

CREATE POLICY users_update_self
  ON public.users
  FOR UPDATE
  TO authenticated
  USING (id = (SELECT auth.uid()))
  WITH CHECK (id = (SELECT auth.uid()));

-- groups
CREATE POLICY groups_select_member_or_creator
  ON public.groups
  FOR SELECT
  TO authenticated
  USING (
    public.is_group_member(id)
    OR created_by = (SELECT auth.uid())
  );

CREATE POLICY groups_insert_self_creator
  ON public.groups
  FOR INSERT
  TO authenticated
  WITH CHECK (created_by = (SELECT auth.uid()));

CREATE POLICY groups_update_admin
  ON public.groups
  FOR UPDATE
  TO authenticated
  USING (public.is_group_admin(id))
  WITH CHECK (public.is_group_admin(id));

-- group_members
CREATE POLICY group_members_select_member
  ON public.group_members
  FOR SELECT
  TO authenticated
  USING (public.is_group_member(group_id));

CREATE POLICY group_members_insert_admin
  ON public.group_members
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_group_admin(group_id));

CREATE POLICY group_members_update_admin
  ON public.group_members
  FOR UPDATE
  TO authenticated
  USING (public.is_group_admin(group_id))
  WITH CHECK (public.is_group_admin(group_id));

CREATE POLICY group_members_delete_admin
  ON public.group_members
  FOR DELETE
  TO authenticated
  USING (public.is_group_admin(group_id));

-- expenses (no DELETE policy)
CREATE POLICY expenses_select_member
  ON public.expenses
  FOR SELECT
  TO authenticated
  USING (public.is_group_member(group_id));

CREATE POLICY expenses_insert_member
  ON public.expenses
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.is_group_member(group_id)
    AND created_by = (SELECT auth.uid())
  );

CREATE POLICY expenses_update_creator_or_admin
  ON public.expenses
  FOR UPDATE
  TO authenticated
  USING (
    public.is_group_member(group_id)
    AND (
      created_by = (SELECT auth.uid())
      OR public.is_group_admin(group_id)
    )
  )
  WITH CHECK (
    public.is_group_member(group_id)
    AND (
      created_by = (SELECT auth.uid())
      OR public.is_group_admin(group_id)
    )
  );

-- expense_splits (immutable once written: no UPDATE or DELETE policy)
CREATE POLICY expense_splits_select_member
  ON public.expense_splits
  FOR SELECT
  TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.expenses AS e
      WHERE e.id = public.expense_splits.expense_id
        AND public.is_group_member(e.group_id)
    )
  );

CREATE POLICY expense_splits_insert_member
  ON public.expense_splits
  FOR INSERT
  TO authenticated
  WITH CHECK (
    EXISTS (
      SELECT 1
      FROM public.expenses AS e
      WHERE e.id = public.expense_splits.expense_id
        AND public.is_group_member(e.group_id)
    )
  );

-- settlements (no direct INSERT or DELETE policy)
CREATE POLICY settlements_select_member
  ON public.settlements
  FOR SELECT
  TO authenticated
  USING (public.is_group_member(group_id));

CREATE POLICY settlements_update_creator_or_admin
  ON public.settlements
  FOR UPDATE
  TO authenticated
  USING (
    public.is_group_member(group_id)
    AND (
      created_by = (SELECT auth.uid())
      OR public.is_group_admin(group_id)
    )
  )
  WITH CHECK (
    public.is_group_member(group_id)
    AND (
      created_by = (SELECT auth.uid())
      OR public.is_group_admin(group_id)
    )
  );

-- idempotency_keys (strictly private to owning user)
CREATE POLICY idempotency_keys_select_own
  ON public.idempotency_keys
  FOR SELECT
  TO authenticated
  USING (user_id = (SELECT auth.uid()));

CREATE POLICY idempotency_keys_insert_own
  ON public.idempotency_keys
  FOR INSERT
  TO authenticated
  WITH CHECK (user_id = (SELECT auth.uid()));

CREATE POLICY idempotency_keys_update_own
  ON public.idempotency_keys
  FOR UPDATE
  TO authenticated
  USING (user_id = (SELECT auth.uid()))
  WITH CHECK (user_id = (SELECT auth.uid()));

CREATE POLICY idempotency_keys_delete_own
  ON public.idempotency_keys
  FOR DELETE
  TO authenticated
  USING (user_id = (SELECT auth.uid()));

-- ============================================================================
-- 7. DEADLOCK-SAFE ATOMIC SETTLEMENT FUNCTION
-- Locks both group_members rows in deterministic user_id ASC order, computes
-- fresh net balances using NUMERIC sums (no bigint overflow), blocks invalid
-- or overpaid repayments, and inserts the active settlement inside one tx.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.record_settlement_atomic(
  p_group_id UUID,
  p_from_user_id UUID,
  p_to_user_id UUID,
  p_amount_paise BIGINT,
  p_currency CHAR(3),
  p_note TEXT DEFAULT NULL
)
RETURNS public.settlements
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_caller_id UUID;
  v_group_currency CHAR(3);
  v_locked_count INT;
  v_from_net NUMERIC;
  v_to_net NUMERIC;
  v_settlement public.settlements;
BEGIN
  -- 1. Verify authenticated caller
  v_caller_id := auth.uid();
  IF v_caller_id IS NULL THEN
    RAISE EXCEPTION 'UNAUTHORIZED: Authentication required.'
      USING ERRCODE = '42501';
  END IF;

  -- 2. Validate inputs before touching locks
  IF p_group_id IS NULL THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Group ID is required.'
      USING ERRCODE = '22023';
  END IF;

  IF p_amount_paise IS NULL OR p_amount_paise <= 0 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Settlement amount must be a positive integer in paise.'
      USING ERRCODE = '22023';
  END IF;

  IF p_from_user_id IS NULL OR p_to_user_id IS NULL OR p_from_user_id = p_to_user_id THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Payer and recipient must be two distinct users.'
      USING ERRCODE = '22023';
  END IF;

  IF p_note IS NOT NULL AND char_length(p_note) > 120 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Note must be 120 characters or fewer.'
      USING ERRCODE = '22023';
  END IF;

  -- 3. Confirm caller belongs to group and is a party or group admin
  IF NOT public.is_group_member(p_group_id)
     OR (
       v_caller_id <> p_from_user_id
       AND v_caller_id <> p_to_user_id
       AND NOT public.is_group_admin(p_group_id)
     ) THEN
    RAISE EXCEPTION 'FORBIDDEN: Caller must be a participant or group admin in this group.'
      USING ERRCODE = '42501';
  END IF;

  -- 4. Verify group exists and currency matches exactly
  SELECT g.currency
  INTO v_group_currency
  FROM public.groups AS g
  WHERE g.id = p_group_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'FORBIDDEN: Group is not accessible.'
      USING ERRCODE = '42501';
  END IF;

  IF p_currency IS NULL OR p_currency IS DISTINCT FROM v_group_currency THEN
    RAISE EXCEPTION 'SETTLEMENT_CURRENCY_MISMATCH: Settlement currency must match group currency (%).',
      v_group_currency
      USING ERRCODE = '23514';
  END IF;

  -- 5. Lock both participants' rows in sorted order to prevent deadlocks
  PERFORM 1
  FROM public.group_members AS gm
  WHERE gm.group_id = p_group_id
    AND gm.user_id IN (p_from_user_id, p_to_user_id)
  ORDER BY gm.user_id ASC
  FOR UPDATE;

  GET DIAGNOSTICS v_locked_count = ROW_COUNT;

  IF v_locked_count <> 2 THEN
    RAISE EXCEPTION 'VALIDATION_ERROR: Both users must be members of this group.'
      USING ERRCODE = '23514';
  END IF;

  -- 6. Recompute live net balances under the lock using NUMERIC intermediates
  --    net = paid - owed + settlements_sent - settlements_received
  SELECT
    COALESCE((
      SELECT SUM(e.amount_paise::NUMERIC)
      FROM public.expenses AS e
      WHERE e.group_id = p_group_id
        AND e.paid_by = p_from_user_id
        AND e.status = 'active'
        AND e.deleted_at IS NULL
    ), 0::NUMERIC)
    - COALESCE((
      SELECT SUM(es.amount_paise::NUMERIC)
      FROM public.expense_splits AS es
      INNER JOIN public.expenses AS e
        ON e.id = es.expense_id
      WHERE e.group_id = p_group_id
        AND es.user_id = p_from_user_id
        AND e.status = 'active'
        AND e.deleted_at IS NULL
    ), 0::NUMERIC)
    + COALESCE((
      SELECT SUM(s.amount_paise::NUMERIC)
      FROM public.settlements AS s
      WHERE s.group_id = p_group_id
        AND s.from_user_id = p_from_user_id
        AND s.status = 'active'
    ), 0::NUMERIC)
    - COALESCE((
      SELECT SUM(s.amount_paise::NUMERIC)
      FROM public.settlements AS s
      WHERE s.group_id = p_group_id
        AND s.to_user_id = p_from_user_id
        AND s.status = 'active'
    ), 0::NUMERIC)
  INTO v_from_net;

  SELECT
    COALESCE((
      SELECT SUM(e.amount_paise::NUMERIC)
      FROM public.expenses AS e
      WHERE e.group_id = p_group_id
        AND e.paid_by = p_to_user_id
        AND e.status = 'active'
        AND e.deleted_at IS NULL
    ), 0::NUMERIC)
    - COALESCE((
      SELECT SUM(es.amount_paise::NUMERIC)
      FROM public.expense_splits AS es
      INNER JOIN public.expenses AS e
        ON e.id = es.expense_id
      WHERE e.group_id = p_group_id
        AND es.user_id = p_to_user_id
        AND e.status = 'active'
        AND e.deleted_at IS NULL
    ), 0::NUMERIC)
    + COALESCE((
      SELECT SUM(s.amount_paise::NUMERIC)
      FROM public.settlements AS s
      WHERE s.group_id = p_group_id
        AND s.from_user_id = p_to_user_id
        AND s.status = 'active'
    ), 0::NUMERIC)
    - COALESCE((
      SELECT SUM(s.amount_paise::NUMERIC)
      FROM public.settlements AS s
      WHERE s.group_id = p_group_id
        AND s.to_user_id = p_to_user_id
        AND s.status = 'active'
    ), 0::NUMERIC)
  INTO v_to_net;

  -- 7. Enforce live balance invariants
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

  -- 8. Insert active settlement attributed to authenticated caller
  INSERT INTO public.settlements (
    group_id,
    from_user_id,
    to_user_id,
    amount_paise,
    currency,
    note,
    status,
    created_by
  )
  VALUES (
    p_group_id,
    p_from_user_id,
    p_to_user_id,
    p_amount_paise,
    v_group_currency,
    p_note,
    'active',
    v_caller_id
  )
  RETURNING *
  INTO v_settlement;

  RETURN v_settlement;
END;
$$;

REVOKE EXECUTE ON FUNCTION
  public.record_settlement_atomic(UUID, UUID, UUID, BIGINT, CHAR(3), TEXT)
FROM PUBLIC, anon;

GRANT EXECUTE ON FUNCTION
  public.record_settlement_atomic(UUID, UUID, UUID, BIGINT, CHAR(3), TEXT)
TO authenticated, service_role;

COMMIT;
