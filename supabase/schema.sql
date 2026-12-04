-- =====================================================================
-- Nxgen Student Registration System — Supabase PostgreSQL Schema & RPC
-- Run once in Supabase Dashboard -> SQL Editor -> New Query
-- =====================================================================

CREATE TABLE IF NOT EXISTS public.students (
  id BIGSERIAL PRIMARY KEY,
  full_name TEXT NOT NULL,
  roll_number TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  section TEXT NOT NULL,
  branch TEXT NOT NULL,
  accepted_by TEXT NOT NULL DEFAULT '',
  registered_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.students ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '';
ALTER TABLE public.students ADD COLUMN IF NOT EXISTS accepted_by TEXT NOT NULL DEFAULT '';
ALTER TABLE public.students DROP CONSTRAINT IF EXISTS students_roll_number_key;

CREATE INDEX IF NOT EXISTS idx_pg_students_roll ON public.students ((LOWER(roll_number)));
CREATE INDEX IF NOT EXISTS idx_pg_students_branch ON public.students (branch);
CREATE INDEX IF NOT EXISTS idx_pg_students_section ON public.students (section);
CREATE INDEX IF NOT EXISTS idx_pg_students_registered_at ON public.students (registered_at);

CREATE OR REPLACE VIEW public.students_numbered AS
SELECT
  ROW_NUMBER() OVER (ORDER BY id ASC)::int AS serial_number,
  id,
  full_name,
  roll_number,
  email,
  section,
  branch,
  accepted_by,
  registered_at
FROM public.students;

CREATE TABLE IF NOT EXISTS public.admins (
  id BIGSERIAL PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  env_fingerprint TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_pg_admins_email_lower ON public.admins ((LOWER(email)));

CREATE TABLE IF NOT EXISTS public.sessions (
  token_hash TEXT PRIMARY KEY,
  admin_id BIGINT NOT NULL REFERENCES public.admins(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  csrf_secret TEXT NOT NULL,
  ip_address TEXT,
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pg_sessions_expires_at ON public.sessions (expires_at);

CREATE TABLE IF NOT EXISTS public.settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.pending_registrations (
  id BIGSERIAL PRIMARY KEY,
  pass_token TEXT NOT NULL UNIQUE,
  full_name TEXT NOT NULL,
  roll_number TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  section TEXT NOT NULL,
  branch TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  accepted_student_id BIGINT,
  accepted_by TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at BIGINT NOT NULL,
  resolved_at TIMESTAMPTZ
);

ALTER TABLE public.pending_registrations ADD COLUMN IF NOT EXISTS email TEXT NOT NULL DEFAULT '';
ALTER TABLE public.pending_registrations ADD COLUMN IF NOT EXISTS accepted_by TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_pg_pending_status ON public.pending_registrations (status);

-- Lock down all tables from public anon access (backend connects with service_role key only)
ALTER TABLE public.students ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pending_registrations ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON public.students_numbered TO service_role;

-- Atomic QR-pass acceptance for up to 30 concurrent hosts
CREATE OR REPLACE FUNCTION public.accept_pending_registration(
  p_pass_token TEXT,
  p_host_email TEXT DEFAULT ''
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pending RECORD;
  v_student_id BIGINT;
  v_now TIMESTAMPTZ := NOW();
  v_now_ms BIGINT := (EXTRACT(EPOCH FROM NOW()) * 1000)::BIGINT;
  v_serial INT;
  v_registered_at TIMESTAMPTZ;
BEGIN
  SELECT id, pass_token, full_name, roll_number, email, section, branch, status, accepted_by, expires_at
  INTO v_pending
  FROM public.pending_registrations
  WHERE pass_token = p_pass_token
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'ok', false,
      'status', 404,
      'error', 'Student QR pass not found.'
    );
  END IF;

  IF v_pending.status = 'accepted' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'status', 409,
      'error',
      CASE
        WHEN COALESCE(v_pending.accepted_by, '') <> ''
          THEN 'This student QR pass has already been accepted and saved by ' || v_pending.accepted_by || '.'
        ELSE 'This student QR pass has already been accepted and saved.'
      END
    );
  END IF;

  IF v_pending.status <> 'pending' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'status', 400,
      'error', 'This QR pass is ' || v_pending.status || ' and cannot be accepted.'
    );
  END IF;

  IF v_pending.expires_at <= v_now_ms THEN
    RETURN jsonb_build_object(
      'ok', false,
      'status', 410,
      'error', 'This QR pass has expired. Please ask the student to submit again.'
    );
  END IF;

  INSERT INTO public.students (full_name, roll_number, email, section, branch, accepted_by, registered_at)
  VALUES (
    v_pending.full_name,
    v_pending.roll_number,
    COALESCE(v_pending.email, ''),
    v_pending.section,
    v_pending.branch,
    COALESCE(p_host_email, ''),
    v_now
  )
  RETURNING id, registered_at INTO v_student_id, v_registered_at;

  UPDATE public.pending_registrations
  SET status = 'accepted',
      accepted_student_id = v_student_id,
      accepted_by = COALESCE(p_host_email, ''),
      resolved_at = v_now
  WHERE id = v_pending.id;

  SELECT serial_number
  INTO v_serial
  FROM public.students_numbered
  WHERE id = v_student_id;

  RETURN jsonb_build_object(
    'ok', true,
    'student', jsonb_build_object(
      'serial_number', v_serial,
      'id', v_student_id,
      'full_name', v_pending.full_name,
      'roll_number', v_pending.roll_number,
      'email', COALESCE(v_pending.email, ''),
      'section', v_pending.section,
      'branch', v_pending.branch,
      'accepted_by', COALESCE(p_host_email, ''),
      'registered_at', v_registered_at
    )
  );
END;
$$;

REVOKE ALL ON FUNCTION public.accept_pending_registration(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.accept_pending_registration(TEXT, TEXT) TO service_role;
