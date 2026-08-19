#!/usr/bin/env node
/**
 * Variant of setup-telnyx-trunk.js for when you already own the outbound
 * caller-ID number and don't want to buy new ones — sets up the Telnyx FQDN
 * Connection + registers the LiveKit outbound trunk using an EXISTING
 * number. No purchase happens in this script at all.
 *
 * Usage:
 *   node scripts/setup-telnyx-outbound-trunk.js              # dry run
 *   node scripts/setup-telnyx-outbound-trunk.js --confirm     # execute for real
 *
 * Required environment variables:
 *   TELNYX_API_KEY
 *   TELNYX_EXISTING_NUMBER            Your existing number, E.164 (+1...)
 *   TELNYX_SIP_CONNECTION_USERNAME    You choose these — becomes the SIP auth
 *   TELNYX_SIP_CONNECTION_PASSWORD    LiveKit uses to authenticate to Telnyx.
 *   LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET
 *   LIVEKIT_SIP_URI                   From the LiveKit Cloud dashboard,
 *                                     Telephony > Configuration — looks like
 *                                     "<subdomain>.sip.livekit.cloud". Do not
 *                                     guess this from LIVEKIT_URL.
 */

import 'dotenv/config';
import { SipClient } from 'livekit-server-sdk';
import { SIPTransport } from '@livekit/protocol';

const CONFIRM = process.argv.includes('--confirm');
const TELNYX_API = 'https://api.telnyx.com/v2';

const REQUIRED_ENV = [
  'TELNYX_API_KEY',
  'TELNYX_EXISTING_NUMBER',
  'TELNYX_SIP_CONNECTION_USERNAME',
  'TELNYX_SIP_CONNECTION_PASSWORD',
  'LIVEKIT_URL',
  'LIVEKIT_API_KEY',
  'LIVEKIT_API_SECRET',
  'LIVEKIT_SIP_URI',
];

function requireEnv() {
  const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
  if (missing.length) {
    console.error(`Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }
  // Telnyx's credential connection user_name field: letters and numbers
  // only, no underscores or other punctuation — fail fast locally instead
  // of round-tripping to the API to find out.
  if (!/^[A-Za-z0-9]+$/.test(process.env.TELNYX_SIP_CONNECTION_USERNAME)) {
    console.error('TELNYX_SIP_CONNECTION_USERNAME must contain only letters and numbers (Telnyx requirement).');
    process.exit(1);
  }
}

async function telnyx(method, path, body) {
  const res = await fetch(`${TELNYX_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${process.env.TELNYX_API_KEY}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Telnyx ${method} ${path} -> ${res.status}: ${JSON.stringify(data.errors ?? data)}`);
  }
  return data.data;
}

async function findNumber(phoneNumber) {
  const params = new URLSearchParams({ 'filter[phone_number]': phoneNumber });
  const [match] = (await telnyx('GET', `/phone_numbers?${params}`)) ?? [];
  if (!match) {
    throw new Error(`${phoneNumber} was not found on this Telnyx account — check TELNYX_EXISTING_NUMBER and TELNYX_API_KEY.`);
  }
  return match;
}

async function main() {
  requireEnv();
  const number = process.env.TELNYX_EXISTING_NUMBER;

  console.log(`Confirming ${number} exists on this Telnyx account...`);
  const existing = await findNumber(number);
  console.log(`Found (id ${existing.id}), currently on connection: ${existing.connection_id ?? 'none'}`);

  if (!CONFIRM) {
    console.log('\n--- DRY RUN --- (no money spent by this script either way)');
    console.log('This would, in order:');
    console.log('  1. Create a Telnyx Outbound Voice Profile');
    console.log('  2. Create a Telnyx FQDN Connection (credential auth) using TELNYX_SIP_CONNECTION_USERNAME/PASSWORD');
    console.log(`  3. Create a Telnyx FQDN pointing at ${process.env.LIVEKIT_SIP_URI}`);
    console.log(`  4. Re-point ${number} at that new connection (replaces its current connection: ${existing.connection_id ?? 'none'})`);
    console.log('  5. Register the trunk with LiveKit via createSipOutboundTrunk()');
    console.log('\nRe-run with --confirm to actually execute this.');
    return;
  }

  console.log('\n--confirm passed — executing for real.\n');

  console.log('1. Creating outbound voice profile...');
  const voiceProfile = await telnyx('POST', '/outbound_voice_profiles', {
    name: 'Umojee outbound',
    traffic_type: 'conversational',
    service_plan: 'global',
  });
  console.log(`   Voice profile ${voiceProfile.id}`);

  console.log('2. Creating FQDN connection...');
  const connection = await telnyx('POST', '/fqdn_connections', {
    active: true,
    anchorsite_override: 'Latency',
    connection_name: 'Umojee outbound trunk',
    user_name: process.env.TELNYX_SIP_CONNECTION_USERNAME,
    password: process.env.TELNYX_SIP_CONNECTION_PASSWORD,
    outbound: { outbound_voice_profile_id: voiceProfile.id },
    transport_protocol: 'TCP',
  });
  console.log(`   Connection ${connection.id}`);

  console.log(`3. Pointing an FQDN at ${process.env.LIVEKIT_SIP_URI}...`);
  await telnyx('POST', '/fqdns', {
    connection_id: connection.id,
    fqdn: process.env.LIVEKIT_SIP_URI,
    port: 5060,
    dns_record_type: 'a',
  });

  console.log(`4. Re-pointing ${number} at the new connection...`);
  await telnyx('PATCH', `/phone_numbers/${existing.id}`, { connection_id: connection.id });

  console.log('5. Registering the trunk with LiveKit...');
  const sip = new SipClient(process.env.LIVEKIT_URL, process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET);
  const trunk = await sip.createSipOutboundTrunk('Umojee outbound (Telnyx)', 'sip.telnyx.com', [number], {
    transport: SIPTransport.SIP_TRANSPORT_TCP,
    authUsername: process.env.TELNYX_SIP_CONNECTION_USERNAME,
    authPassword: process.env.TELNYX_SIP_CONNECTION_PASSWORD,
    headers: { 'X-Telnyx-Username': process.env.TELNYX_SIP_CONNECTION_USERNAME },
  });

  console.log('\n--- Done ---');
  console.log(`LiveKit outbound trunk ID: ${trunk.sipTrunkId}`);
  console.log('\nAdd these to backend/.env:');
  console.log(`  LIVEKIT_OUTBOUND_TRUNK_ID=${trunk.sipTrunkId}`);
  console.log(`  TELNYX_DEV_NUMBER_1=${number}`);
}

main().catch((err) => {
  console.error('\nSetup failed:', err.message);
  process.exit(1);
});
