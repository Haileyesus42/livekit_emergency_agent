# LiveKit Emergency Agent

An outbound voice-call pipeline that notifies a person's emergency contacts when they trigger an SOS — no human dispatcher in the loop.

The service takes an SOS event from a mobile app, geocodes the last known location, and dials the user's emergency contacts in priority order. When a contact answers, a conversational AI agent briefs them on what happened and answers questions. If nobody picks up, it falls back to SMS. Every attempt is written to an append-only audit trail, so an entire incident can be reconstructed after the fact.

> **Status:** integration-ready prototype. Both services run end-to-end against live LiveKit, Telnyx, and Africa's Talking accounts; the integration into the Umojee backend (`backend-main`) is specified in [`docs/INTEGRATION.md`](docs/INTEGRATION.md) but not yet merged.

---

## Contents

- [Architecture](#architecture)
- [How a call is placed](#how-a-call-is-placed)
- [Repository layout](#repository-layout)
- [Quick start](#quick-start)
- [Configuration](#configuration)
- [HTTP API](#http-api)
- [Design decisions](#design-decisions)
- [Testing](#testing)
- [Operational limits](#operational-limits)

---

## Architecture

Two cooperating services, plus the infrastructure they depend on:

```
Mobile app ──► backend-main (ai-concierge)
                    │  POST /dispatch  (trusted headers)
                    ▼
        ┌───────────────────────────────┐
        │  livekit-orchestrator (Node)  │
        │  retry · AMD · queue · audit  │
        └───────┬───────────────┬───────┘
                │               │
      Postgres audit DB     Redis call-slot queue
                │
                │ LiveKit agent dispatch (SIP via Telnyx trunk)
                ▼
        ┌───────────────────────────────┐
        │   livekit-agent (Python)      │
        │  AMD → opening → briefing     │
        │  → closing (Groq STT/LLM/TTS) │
        └───────────────┬───────────────┘
                        │ PSTN call
                        ▼
                 Emergency contact
```

`livekit-orchestrator` is the only service the backend talks to. It owns retry policy, answering-machine detection (AMD) coordination, call concurrency, SMS fallback, and its own audit schema. `livekit-agent` is stateless per call: it is dispatched into a LiveKit room by the orchestrator, runs the conversation, and reports its AMD verdict back.

The orchestrator deliberately stores **no user, contact, or medical data**. Every dispatch request carries an inline snapshot of the user and their contacts, which is used for that incident only. Identity and contact records remain in `backend-main`.

## How a call is placed

1. `POST /dispatch` accepts an event snapshot and — in the same request — writes the `emergency_events` row plus its first status-log entry, then returns `202` with an `eventId`. The caller is never kept waiting for a phone to ring.
2. Everything after that runs off the request cycle in `handleEmergencyEvent`: optional reverse geocoding of the GPS fix, then contact selection.
3. Up to **three** contacts are dialled in priority order. Each attempt acquires a Redis-backed concurrency slot, places an outbound SIP call through LiveKit, and waits up to `AMD_WAIT_TIMEOUT_SECONDS` for the agent's answering-machine verdict.
4. A human answer hands the call to the Python agent, which runs a staged conversation: confirm identity, earn permission to speak, brief the contact on the emergency, answer questions, close.
5. Voicemail and IVR are detected and skipped rather than left a message; the orchestrator moves to the next contact.
6. If every attempt fails, an SMS with the location description is sent via Africa's Talking.
7. Each step appends to `emergency_event_status_log` and `call_attempts`, so a complete timeline survives a crash mid-flight.

Dispatch is idempotent: a repeated `requestId` is recorded as `already_accepted` and does not start a second call chain.

## Repository layout

```
services/
  livekit-orchestrator/     Node 20 · Express · Postgres · Redis
    src/routes/             /dispatch, /health*, /webhooks/*
    src/orchestrator/       handleEmergency.js — the call pipeline
    src/queue/              Redis call-slot queue, AMD signal plumbing
    src/services/           events, attempts, geocoding, SMS, telephony
    db/migrations/          SQL schema for the audit trail
    scripts/                one-off Telnyx/LiveKit trunk setup, test dispatch
  livekit-agent/            Python 3.11 · livekit-agents
    main.py                 worker entrypoint, AMD configuration
    conversation_flow.py    Opening → Briefing → Closing agent handoffs
    context.py              job-metadata parsing and fact extraction
    groq_tts.py             Groq TTS client (see Design decisions)
mobile/                     Expo client that triggers SOS
docs/                       integration contract and deployment plan
docker-compose.yml          local Postgres + Redis
```

## Quick start

Requirements: Docker, Node.js ≥ 20, Python 3.11, and a LiveKit Cloud project (Telnyx and Africa's Talking are only needed for real calls).

```bash
# 1. Local Postgres + Redis
docker compose up -d

# 2. Orchestrator
cd services/livekit-orchestrator
cp .env.example .env          # fill in tokens; see Configuration
npm install
npm run db:migrate
npm run dev                   # http://localhost:3000

# 3. Voice agent (separate terminal)
cd services/livekit-agent
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env          # AGENT_CALLBACK_SECRET must match the orchestrator
python main.py dev
```

Verify the stack is healthy:

```bash
curl -s localhost:3000/health/ready
# {"status":"ok","db":"ok","redis":"ok"}
```

Simulate a full SOS without spending money on telephony — with no LiveKit credentials configured, each call attempt fails fast, falls through to escalation, and exercises the SMS path and audit trail exactly as in production:

```bash
npm run dispatch:test
```

A step-by-step walkthrough from "no accounts configured" to "a real phone rings", including the SQL queries that show what happened, is in [`TESTING.md`](TESTING.md).

## Configuration

All variables are documented inline in [`services/livekit-orchestrator/.env.example`](services/livekit-orchestrator/.env.example). The ones that matter most:

| Variable | Purpose |
|---|---|
| `DATABASE_URL`, `REDIS_URL` | Audit database and concurrency queue |
| `INTERNAL_EVENT_TOKEN` | Shared secret on inbound `/dispatch` (must match the caller) |
| `AGENT_CALLBACK_SECRET` | Shared secret on the agent's AMD callback; identical on both services |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | LiveKit project credentials |
| `LIVEKIT_OUTBOUND_TRUNK_ID` | LiveKit trunk ID (`ST_…`), created by `scripts/setup-telnyx-trunk.js` |
| `MAX_CONCURRENT_CALLS` | Concurrent outbound calls; default `5` matches the LiveKit free-tier cap |
| `AMD_WAIT_TIMEOUT_SECONDS` | How long to wait for the answering-machine verdict before failing the attempt |
| `AFRICASTALKING_*` | SMS fallback credentials |

Telnyx credentials are only read by the one-off setup scripts — the running services never call Telnyx directly; LiveKit handles SIP on their behalf.

## HTTP API

| Method | Path | Description |
|---|---|---|
| `POST` | `/dispatch` | Accept an SOS event; authenticated by trusted headers |
| `GET` | `/health` | Liveness |
| `GET` | `/health/ready` | Readiness — Postgres and Redis reachable |
| `GET` | `/health/call-queue` | Current queue depth and capacity |
| `POST` | `/webhooks/livekit` | Signed LiveKit room events (call finished, participant joined) |
| `POST` | `/webhooks/agent/amd-result` | AMD verdict from the Python agent (bearer token) |
| `POST` | `/webhooks/telnyx-debug` | Raw Telnyx event capture for local debugging |

The `/dispatch` contract — request body, headers, and the exact `_send_voice()` branch it replaces — is specified in [`docs/INTEGRATION.md`](docs/INTEGRATION.md).

## Design decisions

- **Orchestration in Node, conversation in Python.** Retry, queueing, and webhook handling map cleanly onto the Express ecosystem; the voice pipeline belongs in `livekit-agents`. Splitting them keeps each service replaceable and lets the agent stay stateless.
- **A separate audit database.** The orchestrator writes only incident data (events, attempts, status log). No personal data is duplicated, so the service can be hosted independently of the main application.
- **Concurrency is enforced at the queue, not hoped for.** LiveKit's free tier caps concurrent agent sessions at five; `MAX_CONCURRENT_CALLS` defaults to that, and the queue returns a clear failure rather than a silent dispatch error.
- **Voicemail is skipped, not filled.** The agent detects machine answers and hangs up so the next contact is tried sooner. The AMD verdict is reported back over an authenticated callback, because the orchestrator is blocked waiting on it.
- **Groq TTS uses a hand-written client.** The `openai` plugin unconditionally sends a `stream_format` field that Groq rejects with a 400 and offers no way to omit — `groq_tts.py` exists solely to work around that.
- **The test path is the production path.** `npm run dispatch:test` drives the same pipeline, minus external calls, which is why the fallback and audit behaviour can be verified for free.

## Testing

[`TESTING.md`](TESTING.md) covers local setup, the no-telephony simulation, a real-call checklist, and the SQL used to inspect the audit trail after each run.

## Operational limits

`docs/DEPLOYMENT.md` sizes the current design against LiveKit Cloud's free tier: roughly 250–300 SOS events per month before overage, with a hard ceiling of five simultaneous calls. That document also records the plan for replacing the incumbent VAPI/Dograh voice provider and every credential the deployment needs.

## License

MIT — see [LICENSE](LICENSE).
