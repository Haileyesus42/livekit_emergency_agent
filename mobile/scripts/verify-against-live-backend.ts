/* eslint-disable no-console */
// One-off verification script (not part of the app or test suite): proves
// the mobile app's actual signRequestBody() implementation is accepted by
// the real, running backend -- not a reimplementation of the check.
import { signRequestBody } from '../src/lib/hmac';

const BASE_URL = 'http://localhost:3000';
const SECRET = 'dev-only-secret-1234567890abcdef';
const USER_ID = '11111111-1111-1111-1111-111111111111';

async function post(path: string, body: unknown) {
  const rawBody = JSON.stringify(body);
  const headers = signRequestBody(SECRET, rawBody);
  const res = await fetch(`${BASE_URL}${path}`, { method: 'POST', headers, body: rawBody });
  const text = await res.text();
  return { status: res.status, body: text };
}

async function main() {
  console.log('--- SOS trigger, real signature from mobile signing code ---');
  const sos = await post('/webhooks/emergency/sos', {
    userId: USER_ID,
    triggerSource: 'button',
    triggeredAt: new Date().toISOString(),
    location: { latitude: 9.0107, longitude: 38.7612, recordedAt: new Date().toISOString(), accuracyMeters: 12 },
  });
  console.log(sos.status, sos.body);
  if (sos.status !== 202) throw new Error('Expected 202 from SOS webhook');

  console.log('--- location update, real signature from mobile signing code ---');
  const loc = await post('/webhooks/location/update', {
    userId: USER_ID,
    latitude: 9.03,
    longitude: 38.74,
    recordedAt: new Date().toISOString(),
    accuracyMeters: 20,
  });
  console.log(loc.status, loc.body);
  if (loc.status !== 201) throw new Error('Expected 201 from location webhook');

  console.log('--- tampered signature (wrong secret) is rejected ---');
  const rawBody = JSON.stringify({ userId: USER_ID, triggerSource: 'button' });
  const badHeaders = signRequestBody('completely-wrong-secret-000000', rawBody);
  const bad = await fetch(`${BASE_URL}/webhooks/emergency/sos`, { method: 'POST', headers: badHeaders, body: rawBody });
  console.log(bad.status);
  if (bad.status !== 401) throw new Error('Expected 401 for a bad signature');

  console.log('\nAll checks passed: mobile signing code is accepted by the live backend.');
}

main().catch((err) => {
  console.error('FAILED:', err);
  process.exit(1);
});
