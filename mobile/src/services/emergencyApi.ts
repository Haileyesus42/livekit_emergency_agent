import { API_BASE_URL } from '../config/constants';
import { getInternalEventToken, getUserId } from './credentials';

export interface LocationSnapshot {
  latitude: number;
  longitude: number;
  recordedAt: string;
  accuracyMeters?: number;
}

// services/livekit-orchestrator has no local users/contacts table anymore —
// the full context travels in every dispatch request (see
// docs/INTEGRATION.md). In the real app this comes from backend-main's
// ClientUser/Wisper; here it's local placeholder test data so this app can
// still exercise the orchestrator standalone. NOT meant to survive once
// this app's SOS trigger is replaced by the real backend-main integration.
const DEV_TEST_PROFILE = {
  user: { fullName: 'Abebe Kebede', preferredLanguage: 'en' },
  medical: {
    bloodType: 'O+',
    allergies: ['penicillin'],
    medications: ['metformin 500mg'],
    conditions: ['type 2 diabetes'],
    emergencyNotes: 'Wears prescription glasses. Keeps insulin kit in a red bag if traveling.',
  },
  contacts: [{ fullName: 'Tigist Kebede', phoneNumber: '+12064261389', relationship: 'sister', priority: 1 }],
};

// The orchestrator dials trusted contacts in priority order (first contact
// first) — the app just triggers the SOS, it doesn't pick who gets called.
export async function triggerSos(location?: LocationSnapshot) {
  const userId = await getUserId();
  const token = await getInternalEventToken();
  if (!userId || !token) {
    throw new Error('No user/token configured on this device — cannot trigger SOS.');
  }

  const response = await fetch(`${API_BASE_URL}/dispatch`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-umojee-auth-verified': 'clientprotect',
      'x-umojee-user-id': userId,
      'x-internal-event-token': token,
    },
    body: JSON.stringify({
      requestId: `${userId}-${Date.now()}`,
      userId,
      triggerSource: 'button',
      triggeredAt: new Date().toISOString(),
      ...(location ? { location } : {}),
      ...DEV_TEST_PROFILE,
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`SOS trigger failed: ${response.status} ${detail}`);
  }

  return response.json() as Promise<{ eventId: string; status: string }>;
}
