-- Umojee emergency assistance platform — initial schema
-- PostgreSQL 14+

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;   -- gen_random_uuid()

-- ---------------------------------------------------------------------------
-- Helper: generic updated_at trigger for mutable tables
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Helper: blocks UPDATE/DELETE on append-only audit tables
CREATE OR REPLACE FUNCTION forbid_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % is not permitted on table %',
    TG_TABLE_NAME, TG_OP, TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------
-- users
-- ---------------------------------------------------------------------------
CREATE TABLE users (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  phone_number        TEXT NOT NULL UNIQUE,            -- E.164, e.g. +251911234567
  full_name           TEXT NOT NULL,
  password_hash       TEXT NOT NULL,
  preferred_language  TEXT NOT NULL DEFAULT 'en',       -- e.g. 'en', 'am'
  wake_word_enabled   BOOLEAN NOT NULL DEFAULT true,
  is_active           BOOLEAN NOT NULL DEFAULT true,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT users_phone_format CHECK (phone_number ~ '^\+[1-9][0-9]{6,14}$')
);

CREATE TRIGGER trg_users_updated_at
  BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- emergency_contacts — trusted contacts, ordered by priority per user
-- ---------------------------------------------------------------------------
CREATE TABLE emergency_contacts (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  full_name     TEXT NOT NULL,
  phone_number  TEXT NOT NULL,
  relationship  TEXT,                                   -- e.g. 'father', 'sister', 'friend'
  priority      SMALLINT NOT NULL,                       -- 1 = called first
  is_active     BOOLEAN NOT NULL DEFAULT true,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT emergency_contacts_phone_format CHECK (phone_number ~ '^\+[1-9][0-9]{6,14}$'),
  CONSTRAINT emergency_contacts_priority_positive CHECK (priority > 0)
);

-- Only one active contact may hold a given priority slot per user
CREATE UNIQUE INDEX ux_emergency_contacts_user_priority_active
  ON emergency_contacts(user_id, priority)
  WHERE is_active;

CREATE INDEX ix_emergency_contacts_user_id ON emergency_contacts(user_id);

CREATE TRIGGER trg_emergency_contacts_updated_at
  BEFORE UPDATE ON emergency_contacts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- medical_profiles — one per user
-- ---------------------------------------------------------------------------
CREATE TABLE medical_profiles (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  blood_type       TEXT CHECK (blood_type IN ('A+','A-','B+','B-','AB+','AB-','O+','O-','unknown')),
  allergies        TEXT[] NOT NULL DEFAULT '{}',
  medications      TEXT[] NOT NULL DEFAULT '{}',
  conditions       TEXT[] NOT NULL DEFAULT '{}',
  emergency_notes  TEXT,                                 -- free-form notes written by the user
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TRIGGER trg_medical_profiles_updated_at
  BEFORE UPDATE ON medical_profiles
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- location_history — periodic GPS pings, append-only, high volume
-- ---------------------------------------------------------------------------
CREATE TABLE location_history (
  id               BIGSERIAL PRIMARY KEY,
  user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  latitude         NUMERIC(9,6) NOT NULL,
  longitude        NUMERIC(9,6) NOT NULL,
  accuracy_meters  NUMERIC(8,2),
  recorded_at      TIMESTAMPTZ NOT NULL,                 -- when the device captured the fix
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),    -- when it hit the server
  CONSTRAINT location_lat_range CHECK (latitude BETWEEN -90 AND 90),
  CONSTRAINT location_lng_range CHECK (longitude BETWEEN -180 AND 180)
);

-- Fetching "last known location" is the hot path — one index covers it
CREATE INDEX ix_location_history_user_recorded
  ON location_history(user_id, recorded_at DESC);

CREATE TRIGGER trg_location_history_no_update
  BEFORE UPDATE OR DELETE ON location_history
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ---------------------------------------------------------------------------
-- emergency_events — root record of one SOS activation. INSERT ONLY.
-- A location snapshot is copied in at trigger time so the event remains a
-- true, immutable record even if location_history keeps accumulating or the
-- user's live location later changes.
-- ---------------------------------------------------------------------------
CREATE TABLE emergency_events (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  trigger_source    TEXT NOT NULL CHECK (trigger_source IN ('wake_word', 'button', 'manual')),
  triggered_at      TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- location snapshot at time of trigger (nullable: device may have no fix yet)
  location_latitude   NUMERIC(9,6),
  location_longitude  NUMERIC(9,6),
  location_recorded_at TIMESTAMPTZ,
  geocoded_address     TEXT,

  raw_payload       JSONB NOT NULL DEFAULT '{}',          -- original signed webhook body, for audit
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ix_emergency_events_user_id ON emergency_events(user_id);
CREATE INDEX ix_emergency_events_created_at ON emergency_events(created_at DESC);

CREATE TRIGGER trg_emergency_events_no_update
  BEFORE UPDATE OR DELETE ON emergency_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- ---------------------------------------------------------------------------
-- emergency_event_status_log — append-only state transitions for an event.
-- Current status = most recent row for the event (see the view below).
-- ---------------------------------------------------------------------------
CREATE TABLE emergency_event_status_log (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id    UUID NOT NULL REFERENCES emergency_events(id) ON DELETE RESTRICT,
  status      TEXT NOT NULL CHECK (status IN (
                'triggered', 'queued', 'calling', 'contact_reached',
                'escalated_next_contact', 'all_contacts_failed',
                'sms_fallback_sent', 'resolved', 'cancelled'
              )),
  detail      JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ix_event_status_log_event_id ON emergency_event_status_log(event_id, created_at);

CREATE TRIGGER trg_event_status_log_no_update
  BEFORE UPDATE OR DELETE ON emergency_event_status_log
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

-- Convenience view: current status per event = latest log row
CREATE VIEW emergency_event_current_status AS
  SELECT DISTINCT ON (event_id)
    event_id, status, detail, created_at AS status_at
  FROM emergency_event_status_log
  ORDER BY event_id, created_at DESC;

-- ---------------------------------------------------------------------------
-- call_attempts — append-only log of every outbound call attempt.
-- Contact details are snapshotted so the log stays accurate even if the
-- contact is later edited or removed.
-- ---------------------------------------------------------------------------
CREATE TABLE call_attempts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id            UUID NOT NULL REFERENCES emergency_events(id) ON DELETE RESTRICT,
  contact_id          UUID REFERENCES emergency_contacts(id) ON DELETE SET NULL,
  attempt_number      SMALLINT NOT NULL,                  -- 1st, 2nd, 3rd contact tried
  contact_snapshot    JSONB NOT NULL,                      -- {full_name, phone_number, relationship, priority}

  sip_call_id         TEXT,
  livekit_room_name   TEXT,

  status              TEXT NOT NULL CHECK (status IN (
                        'dialing', 'ringing', 'answered', 'no_answer',
                        'busy', 'voicemail_detected', 'failed', 'completed'
                      )),
  amd_result          TEXT,                                -- Telnyx AMD result, if applicable

  started_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  ended_at            TIMESTAMPTZ,
  duration_seconds     INTEGER,
  error_detail         TEXT,

  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT call_attempts_attempt_number_positive CHECK (attempt_number > 0)
);

CREATE INDEX ix_call_attempts_event_id ON call_attempts(event_id);
CREATE INDEX ix_call_attempts_status ON call_attempts(status);
CREATE INDEX ix_call_attempts_sip_call_id ON call_attempts(sip_call_id);

CREATE TRIGGER trg_call_attempts_no_delete
  BEFORE DELETE ON call_attempts
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();
-- Note: UPDATE is allowed here (not blocked) because a single attempt's
-- lifecycle (dialing -> ringing -> answered/failed) is recorded on one row,
-- updated as LiveKit/Telnyx webhooks report progress. DELETE is still forbidden.

-- ---------------------------------------------------------------------------
-- sms_fallback_log — append-only log of SMS sent when all calls fail
-- ---------------------------------------------------------------------------
CREATE TABLE sms_fallback_log (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id            UUID NOT NULL REFERENCES emergency_events(id) ON DELETE RESTRICT,
  contact_id          UUID REFERENCES emergency_contacts(id) ON DELETE SET NULL,
  contact_snapshot    JSONB NOT NULL,
  phone_number        TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('sent', 'failed', 'delivered')),
  provider_message_id TEXT,
  error_detail        TEXT,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ix_sms_fallback_log_event_id ON sms_fallback_log(event_id);

CREATE TRIGGER trg_sms_fallback_log_no_update
  BEFORE UPDATE OR DELETE ON sms_fallback_log
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation();

COMMIT;
