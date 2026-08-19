#!/usr/bin/env node
// Fires one test dispatch request against a locally-running orchestrator,
// standing in for what backend-main's ai-concierge would send in production
// (see docs/INTEGRATION.md). There's no local seed data to trigger against
// anymore — this service has no users/contacts table of its own — so a
// full example payload is included directly here instead.
//
// Usage: INTERNAL_EVENT_TOKEN=... node scripts/dispatch-test-event.js [baseUrl]

const baseUrl = process.argv[2] ?? 'http://localhost:3000';
const token = process.env.INTERNAL_EVENT_TOKEN;

if (!token) {
  console.error('Set INTERNAL_EVENT_TOKEN in the environment first (must match the orchestrator\'s own).');
  process.exit(1);
}

const payload = {
  requestId: crypto.randomUUID(),
  userId: 'test-user-1',
  triggerSource: 'button',
  triggeredAt: new Date().toISOString(),
  location: {
    latitude: 11.5821,
    longitude: 37.3689,
    recordedAt: new Date().toISOString(),
  },
  user: {
    fullName: 'Abebe Kebede',
    preferredLanguage: 'en',
  },
  medical: {
    bloodType: 'O+',
    allergies: ['penicillin'],
    medications: ['metformin 500mg'],
    conditions: ['type 2 diabetes'],
    emergencyNotes: 'Wears prescription glasses. Keeps insulin kit in a red bag if traveling.',
  },
  contacts: [
    { fullName: 'Tigist Kebede', phoneNumber: '+12064261389', relationship: 'sister', priority: 1 },
  ],
};

const response = await fetch(`${baseUrl}/dispatch`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'x-umojee-auth-verified': 'clientprotect',
    'x-umojee-user-id': payload.userId,
    'x-internal-event-token': token,
  },
  body: JSON.stringify(payload),
});

console.log(response.status, await response.text());
