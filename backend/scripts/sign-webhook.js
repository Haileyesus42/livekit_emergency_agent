#!/usr/bin/env node
// Signs a JSON payload the same way the mobile app must, for local testing.
// Usage: node scripts/sign-webhook.js '<json-body>'
// Prints the headers to pass to curl.

import crypto from 'node:crypto';

const secret = process.env.MOBILE_WEBHOOK_HMAC_SECRET;
if (!secret) {
  console.error('Set MOBILE_WEBHOOK_HMAC_SECRET in the environment first.');
  process.exit(1);
}

const body = process.argv[2];
if (!body) {
  console.error('Usage: node scripts/sign-webhook.js \'<json-body>\'');
  process.exit(1);
}

const timestamp = Math.floor(Date.now() / 1000).toString();
const signature = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

console.log(`-H "x-umojee-timestamp: ${timestamp}" -H "x-umojee-signature: sha256=${signature}"`);
