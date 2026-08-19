# Testing guide

Everything below was actually run against real services while building each
step — this consolidates it into one reproducible path, from "no external
accounts configured" up to a real phone ringing.

## 1. One-time local setup

```bash
# Postgres + Redis
docker compose up -d
# If you already have Postgres/Redis running locally on 5432/6379:
#   POSTGRES_PORT=55432 REDIS_PORT=56379 docker compose up -d

cd services/livekit-orchestrator
cp .env.example .env
# fill in INTERNAL_EVENT_TOKEN and AGENT_CALLBACK_SECRET with any long
# random strings — they just need to match services/livekit-agent/.env's
# copy of AGENT_CALLBACK_SECRET later.
npm install
npm run db:migrate
```

This service has no local users/contacts table (see `docs/INTEGRATION.md`)
— every test dispatch carries its own contact/medical/user data inline.
`scripts/dispatch-test-event.js` has a ready-made example payload with a
fake `+1...` contact number; edit it directly to point at a real phone you
can answer.

## 2. Start the orchestrator

```bash
cd services/livekit-orchestrator
npm run dev
curl -s localhost:3000/health/ready   # {"status":"ok","db":"ok","redis":"ok"}
```

## 3. Simulate an SOS with a script — no telephony required

This exercises the entire pipeline (dispatch → geocoding → call attempts →
SMS fallback) without needing LiveKit or Telnyx configured at all. Without
`LIVEKIT_API_KEY`/`LIVEKIT_OUTBOUND_TRUNK_ID` set, each call attempt fails
fast with a clear config error and the pipeline correctly falls through to
escalation and SMS fallback — useful for verifying the audit trail
(`emergency_event_status_log`, `call_attempts`, `sms_fallback_log`) without
spending anything.

```bash
cd services/livekit-orchestrator
npm run dispatch:test
```

Expect `202 {"eventId": "...", "status": "accepted"}` immediately, then
check what actually happened:

```bash
EID=<the eventId from above>
psql "$DATABASE_URL" -c "SELECT status, detail FROM emergency_event_status_log WHERE event_id = '$EID' ORDER BY created_at;"
psql "$DATABASE_URL" -c "SELECT attempt_number, status, error_detail FROM call_attempts WHERE event_id = '$EID' ORDER BY attempt_number;"
```

See `docs/INTEGRATION.md` for the full `/dispatch` request contract (this
is exactly what backend-main's `ai-concierge` would send in production).

## 4. Test the voice agent without placing a real call

```bash
cd services/livekit-agent
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env   # fill in a real GROQ_API_KEY
```

`main.py`'s entrypoint detects when it's running under console mode
(`ctx.is_fake_job()`) and skips waiting for a SIP participant and running
AMD — neither makes sense against your own terminal mic. Instead of getting
generic placeholder text, feed it realistic data via `CONSOLE_TEST_METADATA`
(the same JSON shape the backend's orchestrator sends as job metadata):

```bash
export CONSOLE_TEST_METADATA='{
  "eventId": "test-1", "attemptNumber": 1,
  "user": {"fullName": "Abebe Kebede"},
  "emergency": {"triggerSource": "button", "locationDescription": "Bole, Addis Ababa"},
  "medical": {"bloodType": "O+", "allergies": ["penicillin"], "medications": ["metformin 500mg"], "conditions": ["type 2 diabetes"], "emergencyNotes": "Keeps insulin kit in a red bag if traveling."},
  "contact": {"fullName": "Tigist Kebede", "relationship": "sister"}
}'
python main.py console
```

You should hear the exact greeting from `context.py`'s `build_greeting()`,
then be able to ask it questions ("what's his blood type?", "where is he?")
and have it answer from the fake metadata above — this is the real
conversational path, not a mock.

## 5. Full real end-to-end test with the two Telnyx numbers

Prerequisites: step 12's `setup-telnyx-trunk.js --confirm` has been run
(you have `LIVEKIT_OUTBOUND_TRUNK_ID`, `TELNYX_DEV_NUMBER_1/2`), and the
agent is running and dispatchable (`python main.py dev` or `start`).

```bash
# services/livekit-orchestrator/.env — fill in real values
LIVEKIT_URL=wss://yourproject.livekit.cloud
LIVEKIT_API_KEY=...
LIVEKIT_API_SECRET=...
LIVEKIT_OUTBOUND_TRUNK_ID=ST_...      # from step 12
TELNYX_DEV_NUMBER_1=+1...
TELNYX_DEV_NUMBER_2=+1...
```

Edit `scripts/dispatch-test-event.js`'s example contact to a real phone you
can answer, start both the orchestrator and the agent, then run
`npm run dispatch:test` again. Your phone should ring from `TELNYX_DEV_NUMBER_1`
(attempt 1 — see `getOutboundCallerId()`'s rotation logic; attempt 2 would
ring from `TELNYX_DEV_NUMBER_2`). Answer it — the agent should already be
live in the room and speak the greeting immediately (proving the "agent
dispatched before the call is placed" ordering actually holds up on a real
call, not just in the room-naming logic).

To test the AMD/voicemail path specifically: let the call go to your phone's
own voicemail instead of answering. The agent should detect the voicemail
greeting, log it, hang up without leaving a message, and the orchestrator
should escalate to `TELNYX_DEV_NUMBER_2` calling your #2 contact — check
`call_attempts.amd_result` and the `escalated_next_contact` status log entry
with `outcome: "voicemail_detected"`.

## 6. Test the mobile app against your local orchestrator

Note: `contacts`/`medical` in the mobile app's trigger request are local
placeholder test data (see `src/services/emergencyApi.ts`) — this app is
kept separate from the real backend-main integration for now (see
`docs/INTEGRATION.md`), it's purely a way to exercise
`services/livekit-orchestrator` standalone.

```bash
cd mobile
cp .env.example .env
# EXPO_PUBLIC_API_BASE_URL must be your machine's LAN IP, not localhost,
# when testing on a physical device (e.g. http://192.168.1.23:3000)
# EXPO_PUBLIC_DEV_USER_ID / EXPO_PUBLIC_DEV_INTERNAL_EVENT_TOKEN should
# match services/livekit-orchestrator/.env's INTERNAL_EVENT_TOKEN.
npm install
npm start   # scan the QR code with Expo Go — no custom build needed
```

Before touching the simulator/device, confirm the app's actual request
shape is accepted by your running orchestrator (no app build needed):

```bash
npx tsx scripts/verify-against-live-backend.ts
```

Then tap the SOS button in the app — it should hit your local orchestrator
the same way `npm run dispatch:test` did in section 3.

## 7. Exposing your local backend for real LiveKit/Telnyx testing (ngrok)

Everything above runs entirely on your machine. The one thing that
genuinely needs a public URL is **LiveKit Cloud delivering the
`room_finished` webhook** (step 9) back to `/webhooks/livekit` — LiveKit's
servers can't reach `localhost`. Everything else in this stack either makes
outbound-only connections (the agent, as a worker) or doesn't need to leave
your machine (mobile app via `adb reverse`/LAN IP, Telnyx traffic which only
ever talks to LiveKit, not to us directly).

This is a testing convenience, not a deployment strategy — when you
integrate this into your separate production server later, that server's
own public domain replaces ngrok entirely; nothing else in this guide
changes.

```bash
ngrok http 3000
```

Note the free tier hands out a **random subdomain on every restart** by
default. To keep the same URL across restarts (so you're not re-pointing
LiveKit's webhook config every time), claim your one free static domain
once at https://dashboard.ngrok.com/domains, then always start with:

```bash
ngrok http 3000 --url https://your-claimed-name.ngrok-free.app
```

Then in the LiveKit Cloud dashboard: **Settings → Webhooks → Create new
webhook** — set the URL to `https://your-domain.ngrok-free.app/webhooks/livekit`,
and set **Signing API key** to the same `LIVEKIT_API_KEY` your backend's
`.env` uses (the `WebhookReceiver` in `routes/livekitWebhook.js` verifies
against that specific key pair — a mismatch here fails signature
verification silently from the backend's point of view). LiveKit's
dashboard has an **Actions → Send a test event** button that's the fastest
way to confirm the wiring before placing a real call.

If the agent runs on a different machine than the orchestrator, its
`BACKEND_AMD_CALLBACK_URL` (`services/livekit-agent/.env`) needs the same
public ngrok URL too, with the `/webhooks/agent/amd-result` path —
`localhost` only works there if both processes are on the same machine.

## 8. Integrating into backend-main

Everything above is for exercising these two services standalone. When
you're ready to wire this into the real production app, see
`docs/INTEGRATION.md` (the exact `/dispatch` contract `ai-concierge` would
call) and `docs/DEPLOYMENT.md` (LiveKit Cloud capacity, per-service
Dockerfiles, CI/networking plan, full env var reference).
