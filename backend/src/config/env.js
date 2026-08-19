import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  DATABASE_URL: z.string().url(),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),

  MOBILE_WEBHOOK_HMAC_SECRET: z.string().min(16, 'must be at least 16 characters'),
  // Shared bearer token for the internal Python-agent -> Node callback that
  // reports AMD (answering machine detection) verdicts. Not exposed to the
  // public internet in a correctly deployed setup, but still checked with a
  // timing-safe comparison rather than trusted as an internal-only channel.
  AGENT_CALLBACK_SECRET: z.string().min(16, 'must be at least 16 characters'),
  // Must exceed the agent's own AMD detection window (20s default) plus
  // network/processing buffer, or we'd give up before the agent even reports.
  AMD_WAIT_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(25),

  REDIS_URL: z.string().default('redis://localhost:6379'),
  MAX_CONCURRENT_CALLS: z.coerce.number().int().positive().default(20),
  // Must cover the longest possible held call: ringing (up to ringingTimeout)
  // plus a full conversation (up to maxCallDuration), plus a safety margin.
  // Purely a crash-recovery safety net — normal releases happen explicitly
  // when a call attempt finishes, well before this expires.
  CALL_SLOT_LEASE_SECONDS: z.coerce.number().int().positive().default(700),
  CALL_QUEUE_WAIT_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(300),

  // Not required yet — validated strictly once the steps that use them are built.
  LIVEKIT_URL: z.string().optional(),
  LIVEKIT_API_KEY: z.string().optional(),
  LIVEKIT_API_SECRET: z.string().optional(),
  LIVEKIT_AGENT_NAME: z.string().default('umojee-emergency-agent'),
  // LiveKit's OWN trunk ID (e.g. "ST_xxxxxxxx"), returned when registering
  // the Telnyx-backed trunk via SipClient.createSipOutboundTrunk() — NOT a
  // Telnyx-side identifier. See scripts/setup-telnyx-trunk.js.
  LIVEKIT_OUTBOUND_TRUNK_ID: z.string().optional(),
  TELNYX_API_KEY: z.string().optional(),
  TELNYX_OUTBOUND_VOICE_PROFILE_ID: z.string().optional(),
  TELNYX_DEV_NUMBER_1: z.string().optional(),
  TELNYX_DEV_NUMBER_2: z.string().optional(),
  AFRICASTALKING_USERNAME: z.string().optional(),
  AFRICASTALKING_API_KEY: z.string().optional(),
  AFRICASTALKING_SENDER_ID: z.string().optional(),
  GEOCODING_API_KEY: z.string().optional(),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:');
  for (const issue of parsed.error.issues) {
    console.error(`  ${issue.path.join('.')}: ${issue.message}`);
  }
  process.exit(1);
}

export const env = parsed.data;
export const isProduction = env.NODE_ENV === 'production';
