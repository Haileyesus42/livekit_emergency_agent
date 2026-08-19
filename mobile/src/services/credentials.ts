import * as SecureStore from 'expo-secure-store';

const USER_ID_KEY = 'umojee_user_id';
const INTERNAL_EVENT_TOKEN_KEY = 'umojee_internal_event_token';

export async function getUserId(): Promise<string | null> {
  return SecureStore.getItemAsync(USER_ID_KEY);
}

export async function setUserId(userId: string): Promise<void> {
  await SecureStore.setItemAsync(USER_ID_KEY, userId);
}

export async function getInternalEventToken(): Promise<string | null> {
  return SecureStore.getItemAsync(INTERNAL_EVENT_TOKEN_KEY);
}

export async function setInternalEventToken(token: string): Promise<void> {
  await SecureStore.setItemAsync(INTERNAL_EVENT_TOKEN_KEY, token);
}

/**
 * DEV-ONLY convenience: seeds SecureStore from EXPO_PUBLIC_DEV_* build-time
 * vars so the app is usable during local development without a login flow
 * (which is out of scope for this build — see mobile/README.md).
 *
 * This must never run in a real release build. `__DEV__` is a compile-time
 * constant in Expo/React Native — Metro's dead-code elimination strips
 * `if (__DEV__)` blocks entirely from production bundles, so this code (and
 * the EXPO_PUBLIC_DEV_* values it reads) does not ship in a real build, as
 * long as this function is only ever called from that guarded path (see
 * App.tsx). This whole flow is local-testing scaffolding for exercising
 * services/livekit-orchestrator standalone — once merged into the real
 * mobile app (see docs/INTEGRATION.md), there's no on-device token at all,
 * the request goes through backend-main's own authenticated API instead.
 */
export async function bootstrapDevCredentialsIfNeeded(): Promise<void> {
  if (!__DEV__) return;

  const [existingUserId, existingToken] = await Promise.all([getUserId(), getInternalEventToken()]);

  if (!existingUserId && process.env.EXPO_PUBLIC_DEV_USER_ID) {
    await setUserId(process.env.EXPO_PUBLIC_DEV_USER_ID);
  }
  if (!existingToken && process.env.EXPO_PUBLIC_DEV_INTERNAL_EVENT_TOKEN) {
    await setInternalEventToken(process.env.EXPO_PUBLIC_DEV_INTERNAL_EVENT_TOKEN);
  }
}
