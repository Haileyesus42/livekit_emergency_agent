-- Dev-only seed data. Do not run in production.
-- Password hash below is bcrypt for the plaintext "password123" — dev use only.

BEGIN;

INSERT INTO users (id, phone_number, full_name, password_hash, preferred_language)
VALUES (
  '11111111-1111-1111-1111-111111111111',
  '+251911234567',
  'Abebe Kebede',
  '$2b$12$KIXQ8y6ZbF3n1a8N9m2p5eYQwR7sT1uV3wX5yZ7aB9cD1eF3gH5iK',
  'en'
);

INSERT INTO emergency_contacts (user_id, full_name, phone_number, relationship, priority)
VALUES
  ('11111111-1111-1111-1111-111111111111', 'Tigist Kebede', '+251922345678', 'sister', 1),
  ('11111111-1111-1111-1111-111111111111', 'Dawit Bekele',  '+251933456789', 'friend', 2),
  ('11111111-1111-1111-1111-111111111111', 'Sara Alemu',    '+251944567890', 'mother', 3);

INSERT INTO medical_profiles (user_id, blood_type, allergies, medications, conditions, emergency_notes)
VALUES (
  '11111111-1111-1111-1111-111111111111',
  'O+',
  ARRAY['penicillin'],
  ARRAY['metformin 500mg'],
  ARRAY['type 2 diabetes'],
  'Wears prescription glasses. Keeps insulin kit in a red bag if traveling.'
);

INSERT INTO location_history (user_id, latitude, longitude, accuracy_meters, recorded_at)
VALUES
  ('11111111-1111-1111-1111-111111111111', 8.9950, 38.7900, 12.5, now() - interval '2 hours'),
  ('11111111-1111-1111-1111-111111111111', 8.9806, 38.7578, 8.0,  now() - interval '5 minutes');

COMMIT;
