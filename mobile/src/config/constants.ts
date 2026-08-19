// Backend base URL. Points at a local dev server by default; override via
// EXPO_PUBLIC_API_BASE_URL for a real deployment. Safe to inline into the
// bundle — it's a public endpoint address, not a secret.
export const API_BASE_URL = process.env.EXPO_PUBLIC_API_BASE_URL ?? 'http://localhost:3000';
