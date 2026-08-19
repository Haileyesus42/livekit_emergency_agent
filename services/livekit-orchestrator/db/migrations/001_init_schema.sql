-- Umojee LiveKit emergency-call orchestrator — schema
-- PostgreSQL 14+
--
-- This service owns only its own call-orchestration audit trail. User,
-- emergency-contact, and medical data are NOT stored here — backend-main's
-- ClientUser/Wisper (MongoDB) is the source of truth for that; this service
-- receives a snapshot of what it needs in each dispatch request and records
-- it alongside the call attempts it makes. See docs/INTEGRATION.md.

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

-- Allows exactly one mutation on emergency_events: a one-time NULL ->
-- value backfill of geocoded_address (reverse-geocoding an incoming GPS fix
-- requires an external HTTP call and must not block the dispatch endpoint's
-- synchronous 202 response, so the row is written first with
-- geocoded_address = NULL and backfilled once that call returns). Every
-- other column, and DELETE entirely, stays blocked.
CREATE OR REPLACE FUNCTION forbid_mutation_except_geocode_backfill()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION '% is append-only: DELETE is not permitted', TG_TABLE_NAME;
  END IF;

  IF OLD.geocoded_address IS NOT NULL THEN
    RAISE EXCEPTION 'emergency_events.geocoded_address has already been set for id %', OLD.id;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.external_user_id IS DISTINCT FROM OLD.external_user_id
     OR NEW.external_request_id IS DISTINCT FROM OLD.external_request_id
     OR NEW.trigger_source IS DISTINCT FROM OLD.trigger_source
     OR NEW.triggered_at IS DISTINCT FROM OLD.triggered_at
     OR NEW.location_latitude IS DISTINCT FROM OLD.location_latitude
     OR NEW.location_longitude IS DISTINCT FROM OLD.location_longitude
     OR NEW.location_recorded_at IS DISTINCT FROM OLD.location_recorded_at
     OR NEW.user_snapshot IS DISTINCT FROM OLD.user_snapshot
     OR NEW.medical_snapshot IS DISTINCT FROM OLD.medical_snapshot
     OR NEW.contacts_snapshot IS DISTINCT FROM OLD.contacts_snapshot
     OR NEW.raw_payload IS DISTINCT FROM OLD.raw_payload
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'emergency_events is append-only except for a one-time geocoded_address backfill';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------
-- emergency_events — root record of one dispatch request from backend-main.
-- INSERT ONLY (except the one-time geocode backfill above). User/contact/
-- medical fields are snapshotted from the request payload, not looked up
-- locally — see docs/INTEGRATION.md for the exact request shape.
-- ---------------------------------------------------------------------------
CREATE TABLE emergency_events (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  external_user_id      TEXT NOT NULL,          -- backend-main ClientUser._id (Mongo ObjectId as a string)
  external_request_id   TEXT NOT NULL,           -- backend-main's x-idempotency-key / request_id — dedupe on this
  trigger_source        TEXT NOT NULL,
  triggered_at          TIMESTAMPTZ NOT NULL DEFAULT now(),

  -- location snapshot at time of trigger (nullable: device may have no fix yet)
  location_latitude     NUMERIC(9,6),
  location_longitude    NUMERIC(9,6),
  location_recorded_at  TIMESTAMPTZ,
  geocoded_address       TEXT,

  user_snapshot          JSONB NOT NULL DEFAULT '{}',   -- {fullName, preferredLanguage, ...}
  medical_snapshot        JSONB NOT NULL DEFAULT '{}',   -- {bloodType, allergies, medications, conditions, notes}
  contacts_snapshot        JSONB NOT NULL DEFAULT '[]',   -- ordered array, index 0 = first to call

  raw_payload             JSONB NOT NULL DEFAULT '{}',    -- original request body, for audit
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Dedupe on the caller's own request id — a retried dispatch (e.g. a proxy
-- timeout on backend-main's side before our 202 got back to it) must not
-- start a second, parallel call chain for the same SOS.
CREATE UNIQUE INDEX ux_emergency_events_external_request_id ON emergency_events(external_request_id);
CREATE INDEX ix_emergency_events_external_user_id ON emergency_events(external_user_id);
CREATE INDEX ix_emergency_events_created_at ON emergency_events(created_at DESC);

CREATE TRIGGER trg_emergency_events_restricted_mutation
  BEFORE UPDATE OR DELETE ON emergency_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation_except_geocode_backfill();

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
-- call_attempts — append-only-ish log of every outbound call attempt.
-- Contact details are snapshotted (not a local FK — there's no local
-- contacts table anymore) so the log stays accurate regardless of what
-- happens to the contact on backend-main's side afterward.
-- ---------------------------------------------------------------------------
CREATE TABLE call_attempts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id            UUID NOT NULL REFERENCES emergency_events(id) ON DELETE RESTRICT,
  attempt_number      SMALLINT NOT NULL,                  -- 1st, 2nd, 3rd contact tried
  contact_snapshot    JSONB NOT NULL,                      -- {fullName, phoneNumber, relationship, priority}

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
