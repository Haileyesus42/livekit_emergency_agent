import { API_BASE_URL } from '../config/constants';
import { signRequestBody } from '../lib/hmac';
import { getUserId, getWebhookSecret } from './credentials';

export interface LocationSnapshot {
  latitude: number;
  longitude: number;
  recordedAt: string;
  accuracyMeters?: number;
}

async function signedPost(path: string, body: unknown): Promise<Response> {
  const secret = await getWebhookSecret();
  if (!secret) {
    throw new Error('No webhook signing secret configured on this device.');
  }

  // Sign the exact string being sent — never re-derive it from `body` later,
  // since a second JSON.stringify is not guaranteed to byte-match (matches
  // the backend's own rule in app.js about not re-serializing req.body).
  const rawBody = JSON.stringify(body);
  const headers = signRequestBody(secret, rawBody);

  return fetch(`${API_BASE_URL}${path}`, { method: 'POST', headers, body: rawBody });
}

// The backend dials trusted contacts in priority order (first contact
// first) — the app just triggers the SOS, it doesn't pick who gets called.
export async function triggerSos(location?: LocationSnapshot) {
  const userId = await getUserId();
  if (!userId) {
    throw new Error('No user configured on this device — cannot trigger SOS.');
  }

  const response = await signedPost('/webhooks/emergency/sos', {
    userId,
    triggerSource: 'button',
    triggeredAt: new Date().toISOString(),
    ...(location ? { location } : {}),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`SOS trigger failed: ${response.status} ${detail}`);
  }

  return response.json() as Promise<{ eventId: string; status: string }>;
}
