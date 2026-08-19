-- emergency_events is meant to be an immutable event log, but geocoding a
-- GPS fix requires an external HTTP call and must not block the webhook's
-- synchronous 202 response. So the row is written first with
-- geocoded_address = NULL, and the orchestrator backfills it once the
-- reverse-geocode call returns. This migration narrows the append-only
-- trigger to allow exactly that one write (NULL -> value, once, no other
-- column touched) and continues to block everything else.

BEGIN;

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
     OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.trigger_source IS DISTINCT FROM OLD.trigger_source
     OR NEW.triggered_at IS DISTINCT FROM OLD.triggered_at
     OR NEW.location_latitude IS DISTINCT FROM OLD.location_latitude
     OR NEW.location_longitude IS DISTINCT FROM OLD.location_longitude
     OR NEW.location_recorded_at IS DISTINCT FROM OLD.location_recorded_at
     OR NEW.raw_payload IS DISTINCT FROM OLD.raw_payload
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'emergency_events is append-only except for a one-time geocoded_address backfill';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER trg_emergency_events_no_update ON emergency_events;

CREATE TRIGGER trg_emergency_events_restricted_mutation
  BEFORE UPDATE OR DELETE ON emergency_events
  FOR EACH ROW EXECUTE FUNCTION forbid_mutation_except_geocode_backfill();

COMMIT;
