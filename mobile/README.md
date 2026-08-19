# Umojee mobile app

React Native (Expo). One button. Pressing it signs a request with HMAC and
tells the backend to call your trusted contacts, in priority order, with a
best-effort current location attached.

## Prerequisites

- Node 20+
- A running backend (see `../backend`) reachable from your device — use your
  machine's LAN IP in `EXPO_PUBLIC_API_BASE_URL`, not `localhost`, when
  testing on a physical device

## Setup

```bash
cp .env.example .env
# fill in EXPO_PUBLIC_API_BASE_URL
npm install
npm test
npm start
```

Scan the QR code with **Expo Go** on your phone (Play Store / App Store) —
no custom native build needed. Everything here (`expo-location`,
`expo-secure-store`) is a first-party Expo module Expo Go already bundles.

The `.env.example` also documents a **dev-only credential bootstrap**
(`EXPO_PUBLIC_DEV_USER_ID` / `EXPO_PUBLIC_DEV_INTERNAL_EVENT_TOKEN`) that
seeds the device's secure storage on first launch — this app has no local
users table to seed against anymore (see `docs/INTEGRATION.md` at the repo
root), the trigger request just needs to match
`services/livekit-orchestrator/.env`'s `INTERNAL_EVENT_TOKEN`. This is a
development convenience, not a real auth flow — see the comment in
`src/services/credentials.ts` for why a production build must not use it.

## Structure

```
src/
  config/constants.ts      API base URL
  services/
    credentials.ts           SecureStore-backed userId + internal event token
    emergencyApi.ts           POST to the orchestrator's /dispatch, trusted-header auth
    location.ts                One-time GPS fetch at the moment SOS is pressed
  screens/HomeScreen.tsx      The whole UI: one button, one status line
  components/SosButton.tsx
```
