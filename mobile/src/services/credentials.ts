import * as SecureStore from 'expo-secure-store';

const USER_ID_KEY = 'umojee_user_id';
const WEBHOOK_SECRET_KEY = 'umojee_webhook_secret';

export async function getUserId(): Promise<string | null> {
  return SecureStore.getItemAsync(USER_ID_KEY);
}

export async function setUserId(userId: string): Promise<void> {
  await SecureStore.setItemAsync(USER_ID_KEY, userId);
}

export async function getWebhookSecret(): Promise<string | null> {
  return SecureStore.getItemAsync(WEBHOOK_SECRET_KEY);
}

export async function setWebhookSecret(secret: string): Promise<void> {
  await SecureStore.setItemAsync(WEBHOOK_SECRET_KEY, secret);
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
 * App.tsx). A production app must instead fetch a per-user signing secret
 * from an authenticated backend endpoint after login and store it here —
 * never bake a real secret into a build via EXPO_PUBLIC_*, since anything
 * with that prefix is inlined into the shipped JS bundle in plain text.
 */
export async function bootstrapDevCredentialsIfNeeded(): Promise<void> {
  if (!__DEV__) return;

  const [existingUserId, existingSecret] = await Promise.all([getUserId(), getWebhookSecret()]);

  if (!existingUserId && process.env.EXPO_PUBLIC_DEV_USER_ID) {
    await setUserId(process.env.EXPO_PUBLIC_DEV_USER_ID);
  }
  if (!existingSecret && process.env.EXPO_PUBLIC_DEV_WEBHOOK_SECRET) {
    await setWebhookSecret(process.env.EXPO_PUBLIC_DEV_WEBHOOK_SECRET);
  }
}
