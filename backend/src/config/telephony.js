import { env } from './env.js';

export function requireTelephonyEnv() {
  const missing = ['LIVEKIT_OUTBOUND_TRUNK_ID'].filter((k) => !env[k]);
  if (missing.length) {
    throw new Error(`Missing telephony configuration: ${missing.join(', ')}`);
  }
}

// This is LiveKit's OWN generated trunk ID (looks like "ST_xxxxxxxx"),
// returned by SipClient.createSipOutboundTrunk() — not a Telnyx-side
// identifier. LiveKit stores the actual Telnyx connection details (address,
// auth credentials) internally against this ID; createSipParticipant only
// ever needs this ID, never anything from Telnyx directly. See
// scripts/setup-telnyx-trunk.js, which creates both sides and prints this
// value.
export function getSipTrunkId() {
  requireTelephonyEnv();
  return env.LIVEKIT_OUTBOUND_TRUNK_ID;
}

// Rotates between the two dev Telnyx numbers by attempt number, rather than
// always using the first one. This is deliberate, not arbitrary: the dev
// trunk is registered with both numbers (see setup-telnyx-trunk.js), and
// leaving `fromNumber` unset when a trunk has more than one number means
// relying on LiveKit's undocumented selection behavior — an explicit,
// predictable rotation is safer and also means both dev numbers actually
// get exercised during testing (see TESTING.md), instead of DEV_NUMBER_2
// sitting configured but unused.
export function getOutboundCallerId(attemptNumber = 1) {
  const numbers = [env.TELNYX_DEV_NUMBER_1, env.TELNYX_DEV_NUMBER_2].filter(Boolean);
  if (numbers.length === 0) return undefined;
  return numbers[(attemptNumber - 1) % numbers.length];
}
