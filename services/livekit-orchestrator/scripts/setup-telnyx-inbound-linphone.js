#!/usr/bin/env node
/**
 * Sets up a Telnyx number to ring a SIP softphone (e.g. Linphone) instead of
 * a real PSTN destination — useful for testing from a country (like
 * Ethiopia) where terminating calls to a real mobile number costs
 * meaningfully more per minute than testing entirely within Telnyx's own
 * SIP infrastructure.
 *
 * By default this PURCHASES ONE NEW US NUMBER (real money) and routes it to
 * a Telnyx Credential Connection that a softphone registers against. If you
 * already own a number you want to use instead, set TELNYX_INBOUND_NUMBER
 * and no purchase happens.
 *
 * This is DRY RUN by default. Pass --confirm to actually execute.
 *
 * Usage:
 *   node scripts/setup-telnyx-inbound-linphone.js              # dry run
 *   node scripts/setup-telnyx-inbound-linphone.js --confirm     # execute for real
 *
 * Required environment variables:
 *   TELNYX_API_KEY
 *   TELNYX_LINPHONE_SIP_USERNAME    You choose these — Linphone registers
 *   TELNYX_LINPHONE_SIP_PASSWORD    with them against sip.telnyx.com.
 *
 * Optional:
 *   TELNYX_INBOUND_NUMBER      Use an existing number instead of buying one.
 *   TELNYX_NUMBER_AREA_CODE    US area code to search in if buying (default: 415)
 */

import 'dotenv/config';

const CONFIRM = process.argv.includes('--confirm');
const TELNYX_API = 'https://api.telnyx.com/v2';

const REQUIRED_ENV = ['TELNYX_API_KEY', 'TELNYX_LINPHONE_SIP_USERNAME', 'TELNYX_LINPHONE_SIP_PASSWORD'];

function requireEnv() {
  const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
  if (missing.length) {
    console.error(`Missing required environment variables: ${missing.join(', ')}`);
    process.exit(1);
  }
  // Telnyx's credential connection user_name field: letters and numbers
  // only, no underscores or other punctuation — fail fast locally instead
  // of round-tripping to the API to find out.
  if (!/^[A-Za-z0-9]+$/.test(process.env.TELNYX_LINPHONE_SIP_USERNAME)) {
    console.error('TELNYX_LINPHONE_SIP_USERNAME must contain only letters and numbers (Telnyx requirement).');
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

async function searchOneAvailableNumber(areaCode) {
  const params = new URLSearchParams({
    'filter[country_code]': 'US',
    'filter[national_destination_code]': areaCode,
    'filter[phone_number_type]': 'local',
    'filter[limit]': '1',
  });
  const results = await telnyx('GET', `/available_phone_numbers?${params}`);
  return results?.[0]?.phone_number ?? null;
}

async function findNumber(phoneNumber) {
  const params = new URLSearchParams({ 'filter[phone_number]': phoneNumber });
  const [match] = (await telnyx('GET', `/phone_numbers?${params}`)) ?? [];
  return match ?? null;
}

async function main() {
  requireEnv();

  const usingExisting = Boolean(process.env.TELNYX_INBOUND_NUMBER);
  const areaCode = process.env.TELNYX_NUMBER_AREA_CODE || '415';

  let number = process.env.TELNYX_INBOUND_NUMBER;
  if (!usingExisting) {
    console.log(`Searching for 1 available US number in area code ${areaCode}...`);
    number = await searchOneAvailableNumber(areaCode);
    if (!number) {
      console.error(`No available numbers found in area code ${areaCode}. Try a different TELNYX_NUMBER_AREA_CODE.`);
      process.exit(1);
    }
    console.log(`Found: ${number}`);
  } else {
    console.log(`Using existing number: ${number}`);
  }

  if (!CONFIRM) {
    console.log('\n--- DRY RUN ---');
    console.log('This would, in order:');
    if (!usingExisting) console.log(`  1. Purchase ${number} (REAL MONEY)`);
    console.log('  2. Create a Telnyx Credential Connection using TELNYX_LINPHONE_SIP_USERNAME/PASSWORD');
    console.log(`  3. Route ${number} to that connection (inbound calls ring whatever registers with those credentials)`);
    console.log('  4. Print the exact settings to enter into Linphone');
    console.log('\nRe-run with --confirm to actually execute this.');
    return;
  }

  console.log('\n--confirm passed — executing for real.\n');

  if (!usingExisting) {
    console.log('1. Purchasing number...');
    const order = await telnyx('POST', '/number_orders', { phone_numbers: [{ phone_number: number }] });
    console.log(`   Order ${order.id} — status: ${order.status}`);
  }

  console.log('2. Creating credential connection (for SIP registration)...');
  const connection = await telnyx('POST', '/credential_connections', {
    connection_name: 'Umojee Linphone test',
    user_name: process.env.TELNYX_LINPHONE_SIP_USERNAME,
    password: process.env.TELNYX_LINPHONE_SIP_PASSWORD,
    active: true,
  });
  console.log(`   Connection ${connection.id}`);

  console.log(`3. Routing ${number} to that connection...`);
  // A freshly purchased number may take a few seconds to appear in the API.
  let phoneNumberRecord = null;
  for (let attempt = 0; attempt < 5 && !phoneNumberRecord; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 3000));
    phoneNumberRecord = await findNumber(number);
  }
  if (!phoneNumberRecord) {
    console.warn(`   ${number} not found yet — the order may still be processing. Assign it to connection ${connection.id} manually in the Telnyx portal once it appears.`);
  } else {
    await telnyx('PATCH', `/phone_numbers/${phoneNumberRecord.id}`, { connection_id: connection.id });
    console.log(`   ${number} -> connection ${connection.id}`);
  }

  console.log('\n--- Done ---');
  console.log('\nEnter these into Linphone (Settings > Manage accounts > Add SIP account):');
  console.log(`  Username:  ${process.env.TELNYX_LINPHONE_SIP_USERNAME}`);
  console.log(`  Password:  ${process.env.TELNYX_LINPHONE_SIP_PASSWORD}`);
  console.log('  Domain:    sip.telnyx.com');
  console.log('  Transport: TCP (or TLS on port 5061 if you prefer encrypted registration)');
  console.log(`\nSet this contact's phone_number in the database to ${number} to have test calls ring Linphone.`);
}

main().catch((err) => {
  console.error('\nSetup failed:', err.message);
  process.exit(1);
});
