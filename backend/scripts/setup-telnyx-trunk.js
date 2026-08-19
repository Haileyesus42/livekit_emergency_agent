#!/usr/bin/env node
/**
 * One-time setup: provisions a Telnyx outbound SIP trunk and registers it
 * with LiveKit as an outbound trunk, wiring the two together.
 *
 * This performs REAL actions on your Telnyx account, including PURCHASING
 * PHONE NUMBERS (real money). It is DRY RUN by default — it prints exactly
 * what it would do and makes no changes. Pass --confirm to actually execute.
 *
 * Usage:
 *   node scripts/setup-telnyx-trunk.js              # dry run
 *   node scripts/setup-telnyx-trunk.js --confirm     # execute for real
 *
 * Required environment variables:
 *   TELNYX_API_KEY                    Telnyx API v2 key
 *   TELNYX_SIP_CONNECTION_USERNAME    You choose this — becomes the SIP auth
 *   TELNYX_SIP_CONNECTION_PASSWORD    username/password LiveKit uses to
 *                                     authenticate to Telnyx.
 *   LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET
 *   LIVEKIT_SIP_URI                   Your project's inbound SIP hostname —
 *                                     look this up in the LiveKit Cloud
 *                                     dashboard under Telephony > Configuration.
 *                                     Looks like "<subdomain>.sip.livekit.cloud".
 *                                     Do NOT guess this from LIVEKIT_URL —
 *                                     it is not reliably the same subdomain.
 *
 * Optional:
 *   TELNYX_NUMBER_AREA_CODE   US area code to search in (default: 415)
 *   TELNYX_NUMBER_COUNT       How many numbers to buy (default: 2)
 */

import 'dotenv/config';
import { SipClient } from 'livekit-server-sdk';
// SIPTransport's .d.ts claims it's re-exported from livekit-server-sdk, but
// at runtime it isn't (verified) — it only actually exists on the
// underlying @livekit/protocol package, so that's imported directly here.
import { SIPTransport } from '@livekit/protocol';

const CONFIRM = process.argv.includes('--confirm');
const TELNYX_API = 'https://api.telnyx.com/v2';

const REQUIRED_ENV = [
  'TELNYX_API_KEY',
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
    console.error('See the header of this script for what each one is.');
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

async function searchAvailableNumbers(areaCode, count) {
  const params = new URLSearchParams({
    'filter[country_code]': 'US',
    'filter[national_destination_code]': areaCode,
    'filter[phone_number_type]': 'local',
    'filter[limit]': String(count),
  });
  const results = await telnyx('GET', `/available_phone_numbers?${params}`);
  return (results ?? []).map((r) => r.phone_number);
}

async function main() {
  requireEnv();

  const areaCode = process.env.TELNYX_NUMBER_AREA_CODE || '415';
  const count = Number(process.env.TELNYX_NUMBER_COUNT || 2);

  console.log(`Searching for ${count} available US numbers in area code ${areaCode}...`);
  const numbers = await searchAvailableNumbers(areaCode, count);

  if (numbers.length === 0) {
    console.error(`No available numbers found in area code ${areaCode}. Try a different TELNYX_NUMBER_AREA_CODE.`);
    process.exit(1);
  }
  console.log(`Found: ${numbers.join(', ')}`);

  if (!CONFIRM) {
    console.log('\n--- DRY RUN ---');
    console.log('This would, in order:');
    console.log(`  1. Purchase ${numbers.length} number(s) above (REAL MONEY)`);
    console.log('  2. Create a Telnyx Outbound Voice Profile');
    console.log('  3. Create a Telnyx FQDN Connection (credential auth) using');
    console.log('     TELNYX_SIP_CONNECTION_USERNAME/PASSWORD');
    console.log(`  4. Create a Telnyx FQDN pointing at ${process.env.LIVEKIT_SIP_URI}`);
    console.log('  5. Associate the purchased number(s) with that connection');
    console.log('  6. Register the trunk with LiveKit via createSipOutboundTrunk()');
    console.log('\nRe-run with --confirm to actually execute this.');
    return;
  }

  console.log('\n--confirm passed — executing for real.\n');

  console.log('1. Purchasing numbers...');
  const order = await telnyx('POST', '/number_orders', {
    phone_numbers: numbers.map((phone_number) => ({ phone_number })),
  });
  console.log(`   Order ${order.id} — status: ${order.status}`);

  console.log('2. Creating outbound voice profile...');
  const voiceProfile = await telnyx('POST', '/outbound_voice_profiles', {
    name: 'Umojee dev outbound',
    traffic_type: 'conversational',
    service_plan: 'global',
  });
  console.log(`   Voice profile ${voiceProfile.id}`);

  console.log('3. Creating FQDN connection...');
  const connection = await telnyx('POST', '/fqdn_connections', {
    active: true,
    anchorsite_override: 'Latency',
    connection_name: 'Umojee dev trunk',
    user_name: process.env.TELNYX_SIP_CONNECTION_USERNAME,
    password: process.env.TELNYX_SIP_CONNECTION_PASSWORD,
    outbound: { outbound_voice_profile_id: voiceProfile.id },
    transport_protocol: 'TCP',
  });
  console.log(`   Connection ${connection.id}`);

  console.log(`4. Pointing an FQDN at ${process.env.LIVEKIT_SIP_URI}...`);
  await telnyx('POST', '/fqdns', {
    connection_id: connection.id,
    fqdn: process.env.LIVEKIT_SIP_URI,
    port: 5060,
    dns_record_type: 'a',
  });

  console.log('5. Associating purchased numbers with the connection...');
  for (const phoneNumber of numbers) {
    const params = new URLSearchParams({ 'filter[phone_number]': phoneNumber });
    const [match] = (await telnyx('GET', `/phone_numbers?${params}`)) ?? [];
    if (!match) {
      console.warn(`   ${phoneNumber}: not found yet (order may still be processing) — associate it manually once it appears in the Telnyx portal.`);
      continue;
    }
    await telnyx('PATCH', `/phone_numbers/${match.id}`, { connection_id: connection.id });
    console.log(`   ${phoneNumber} -> connection ${connection.id}`);
  }

  console.log('6. Registering the trunk with LiveKit...');
  const sip = new SipClient(process.env.LIVEKIT_URL, process.env.LIVEKIT_API_KEY, process.env.LIVEKIT_API_SECRET);
  const trunk = await sip.createSipOutboundTrunk('Umojee dev (Telnyx)', 'sip.telnyx.com', numbers, {
    transport: SIPTransport.SIP_TRANSPORT_TCP,
    authUsername: process.env.TELNYX_SIP_CONNECTION_USERNAME,
    authPassword: process.env.TELNYX_SIP_CONNECTION_PASSWORD,
    // Telnyx requires the username in a custom header on the first INVITE
    // to authenticate reliably — see LiveKit's Telnyx trunk setup guide.
    headers: { 'X-Telnyx-Username': process.env.TELNYX_SIP_CONNECTION_USERNAME },
  });

  console.log('\n--- Done ---');
  console.log(`LiveKit outbound trunk ID: ${trunk.sipTrunkId}`);
  console.log('\nAdd these to backend/.env:');
  console.log(`  LIVEKIT_OUTBOUND_TRUNK_ID=${trunk.sipTrunkId}`);
  console.log(`  TELNYX_DEV_NUMBER_1=${numbers[0]}`);
  if (numbers[1]) console.log(`  TELNYX_DEV_NUMBER_2=${numbers[1]}`);
  console.log(`  TELNYX_OUTBOUND_VOICE_PROFILE_ID=${voiceProfile.id}`);
}

main().catch((err) => {
  console.error('\nSetup failed:', err.message);
  process.exit(1);
});
