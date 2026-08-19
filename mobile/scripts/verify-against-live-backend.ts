/* eslint-disable no-console */
// One-off verification script (not part of the app or test suite): proves
// the real, running orchestrator accepts the exact request shape
// src/services/emergencyApi.ts sends — /dispatch, trusted-header auth, full
// context inline (see docs/INTEGRATION.md).

const BASE_URL = 'http://localhost:3000';
const TOKEN = 'dev-only-secret-1234567890abcdef';
const USER_ID = 'test-user-1';

function headers(userId: string, token: string) {
  return {
    'content-type': 'application/json',
    'x-umojee-auth-verified': 'clientprotect',
    'x-umojee-user-id': userId,
    'x-internal-event-token': token,
  };
}

async function post(path: string, body: unknown, authHeaders: Record<string, string>) {
  const res = await fetch(`${BASE_URL}${path}`, { method: 'POST', headers: authHeaders, body: JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text };
}

async function main() {
  const dispatchBody = {
    requestId: `${USER_ID}-${Date.now()}`,
    userId: USER_ID,
    triggerSource: 'button',
    triggeredAt: new Date().toISOString(),
    location: { latitude: 9.0107, longitude: 38.7612, recordedAt: new Date().toISOString() },
    user: { fullName: 'Abebe Kebede', preferredLanguage: 'en' },
    medical: { bloodType: 'O+', allergies: ['penicillin'], medications: [], conditions: [], emergencyNotes: null },
    contacts: [{ fullName: 'Tigist Kebede', phoneNumber: '+12064261389', relationship: 'sister', priority: 1 }],
  };

  console.log('--- SOS dispatch, real trusted-header auth ---');
  const sos = await post('/dispatch', dispatchBody, headers(USER_ID, TOKEN));
  console.log(sos.status, sos.body);
  if (sos.status !== 202) throw new Error('Expected 202 from /dispatch');

  console.log('--- wrong internal event token is rejected ---');
  const bad = await post('/dispatch', dispatchBody, headers(USER_ID, 'completely-wrong-token-000000'));
  console.log(bad.status);
  if (bad.status !== 401) throw new Error('Expected 401 for a bad internal event token');

  console.log('--- mismatched x-umojee-user-id vs body.userId is rejected ---');
  const mismatch = await post('/dispatch', dispatchBody, headers('someone-else', TOKEN));
  console.log(mismatch.status);
  if (mismatch.status !== 403) throw new Error('Expected 403 for a user id mismatch');

  console.log('\nAll checks passed: the real /dispatch request shape is accepted by the live orchestrator.');
}

main().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
