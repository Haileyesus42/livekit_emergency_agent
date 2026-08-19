# Deployment plan

Covers: LiveKit Cloud free-tier capacity, the deployment plan for wiring
these two services into backend-main's infrastructure, and every env
variable/credential needed. See `docs/INTEGRATION.md` for the application-
level integration contract (the `/dispatch` request shape, auth headers).

## 1. LiveKit Cloud free tier — how long it covers us

Source: [livekit.com/pricing](https://livekit.com/pricing), verified directly (not a secondary summary).

### What's included, per month, on the free "Build" tier

| Resource                          | Included        | Overage rate       |
|------------------------------------|------------------|---------------------|
| Agent session minutes             | 1,000            | $0.01/min           |
| Concurrent agent sessions          | 5 (hard cap)     | —                    |
| Agent deployments                  | 1 (hard cap)     | —                    |
| Inbound telephony minutes          | 50               | $0.01/min           |
| Third-party SIP minutes (our case) | 1,000            | $0.004/min          |
| WebRTC minutes                     | 5,000            | $0.0004–0.0005/min  |
| Concurrent connections             | 100              | —                    |
| Downstream data transfer           | 50 GB            | $0.12/GB            |
| Inference credits                  | $2.50 (~50 min)  | passthrough          |
| 1 free US local number             | included         | (not used by us — we bring our own Telnyx numbers) |

Next tier, **Ship, $50/mo**: 5,000 agent-session minutes (5x), 20 concurrent
sessions (4x), 2 deployments.

### How our usage maps onto these pools

Every emergency call attempt draws from **two pools simultaneously**: 1
agent session (the Python worker job) + SIP minutes (our Telnyx trunk, an
outbound call — this is "third-party SIP," not LiveKit's own "inbound
telephony," which only applies to LiveKit-hosted numbers we don't use).
WebRTC minutes are also consumed but at 5,000/mo included, they're not the
binding constraint — agent-session and SIP minutes are, since both sit at
1,000/mo and get consumed together per call.

**Assumption, stated explicitly** (no production usage data exists yet):
~2 minutes average per completed call attempt (greeting + AMD wait + a
short Q&A exchange — real local testing has shown 40–90s for shorter
exchanges; budgeting higher for the fuller staged conversation).

| Metric                                   | Value                        |
|-------------------------------------------|-------------------------------|
| Agent-session ceiling                      | 1,000 min ÷ 2 min/call = **~500 call attempts/mo** |
| SIP-minutes ceiling                        | 1,000 min ÷ 2 min/call = **~500 call attempts/mo** (same order — both run out together) |
| Attempts per SOS event (retry across contacts) | ~1.5–2 (assumption) |
| **SOS events/month before hitting free-tier overage** | **~250–300** (~8–10/day) |

**Hard concurrency cap, independent of monthly minutes**: only 5 emergency
calls can be *in progress* at once on free tier, regardless of how much of
the monthly minute pool remains. `MAX_CONCURRENT_CALLS` is now defaulted to
`5` in `services/livekit-orchestrator/.env.example` to match — raising it
past 5 without upgrading the LiveKit plan just means the 6th+ concurrent
call fails at LiveKit's dispatch level, invisibly to our own queue.

**1 agent deployment** is enough for one production worker, but blocks
running a second (e.g. staging) deployment simultaneously on free tier.

### Sizing against backend-main's own stated scale target

The architecture review's stated year-1 target is "tens of thousands of MAU,
hundreds of bookings/day." SOS events are a rare-safety-event feature, not a
routine one — even a generous assumption of 1% of MAU triggering an SOS in
a given month:

| MAU     | SOS events/mo (1% assumption) | Fits free tier (~275/mo)? |
|--------:|-------------------------------:|:---------------------------:|
| 1,000   | 10                              | Yes, comfortably            |
| 10,000  | 100                             | Yes, comfortably            |
| 27,500  | ~275                            | Right at the edge           |
| 100,000 | 1,000                           | No — needs Ship ($50/mo)    |

**Recommendation**: start on the free tier (matches this repo's current
LiveKit Cloud project already in use for local testing). Upgrade to Ship
($50/mo) once monthly SOS volume approaches ~250 events, or immediately if
running a staging deployment alongside production (the 1-deployment cap).
Self-hosting only breaks even above ~1.5M agent-minutes/month (~750,000
call attempts/month) — multiple orders of magnitude beyond any realistic
near-term SOS volume — so it's not worth revisiting until there's real
evidence usage is approaching that range.

## 2. Deployment plan

Matches backend-main's actual conventions (per-service Dockerfile, GitLab CI
build/scan/deploy against an out-of-repo prod compose file, nginx for
public-facing WS, trusted-header auth for internal service-to-service
calls) rather than introducing a new pattern.

### What's already done in this repo

- `services/livekit-orchestrator/Dockerfile` — `node:20-alpine`, no build
  step (plain ESM JS), non-root user, `/health` healthcheck.
- `services/livekit-agent/Dockerfile` — `python:3.11-slim`, non-root user,
  TCP healthcheck against the worker's internal port.

### What happens in backend-main when this is actually integrated (not done here)

1. **Copy both service directories** into `backend-main/services/` (they're
   already named `livekit-orchestrator`/`livekit-agent` to drop in cleanly).
2. **CI**: add to `.gitlab-ci.yml` — a `lint:livekit-orchestrator` job (advisory,
   `npx tsc --noEmit` equivalent isn't needed since there's no TS, so a
   plain syntax/lint check is enough) and `lint:livekit-agent` (`ruff check`,
   matching the other Python services); `build-livekit-orchestrator`/
   `build-livekit-agent` jobs (`needs: [lint:...]`); add both images to the
   `scan` job; add both container names to the `deploy` job's
   `docker compose ... up -d --force-recreate` service list.
3. **Networking**: neither service needs a public nginx entry.
   `livekit-orchestrator` is called server-to-server by `ai-concierge` only
   (same pattern as `ai-concierge` calling back into Node) — bind it to
   `127.0.0.1:3000` (or a private network the two containers share) with no
   public route. `livekit-agent` makes *outbound* connections to LiveKit
   Cloud (`wss://`) to receive dispatched jobs — it never listens for public
   inbound traffic at all, so it needs no networking changes beyond
   outbound internet access.
4. **Database**: `livekit-orchestrator` needs its own Postgres database (or
   a dedicated schema in a shared instance) — it does not touch
   backend-main's MongoDB. Run `npm run db:migrate` once against it.
5. **Secrets**: add the new env vars (full list below) as GitLab CI/CD
   variables, matching current practice; move to Infisical whenever that
   migration happens for the rest of the services.
6. **Prod compose file**: add `livekit-orchestrator` and `livekit-agent`
   service blocks to the out-of-repo `/home/teddy/umoja-deploy/docker-compose.yml`,
   matching how `api`/`booking-ai`/`voice-tone-assistant` are already
   declared there — only someone with access to that host/file can do this.
7. **Rollout order**: deploy both services standalone first and validate with
   `scripts/dispatch-test-event.js` hitting `livekit-orchestrator` directly
   (no `ai-concierge` involvement yet) → wire the `livekit` branch into
   `_send_voice()` behind `EMERGENCY_VOICE_PROVIDER` and test one real SOS
   event end-to-end → once validated, delete the VAPI/Dograh code paths per
   the decision to fully replace them, not keep them as a fallback.

## 3. Environment variables / credentials — complete list

### `services/livekit-orchestrator/.env`

| Variable                       | Required? | Local-testing only? | Notes                                                                 |
|----------------------------------|:---------:|:---------------------:|-------------------------------------------------------------------------|
| `NODE_ENV`                      | default `development` |            | `production` in deployment                                              |
| `PORT`                          | default `3000` |                    |                                                                           |
| `LOG_LEVEL`                     | default `info` |                    |                                                                           |
| `DATABASE_URL`                  | ✅        |                       | This service's own Postgres — not backend-main's MongoDB                |
| `DATABASE_POOL_MAX`             | default `10` |                    |                                                                           |
| `INTERNAL_EVENT_TOKEN`          | ✅        |                       | Shared secret with `ai-concierge` — same value both sides. Alias: `AI_NODE_EVENT_TOKEN` |
| `AGENT_CALLBACK_SECRET`         | ✅        |                       | Shared with `livekit-agent`'s own `.env` — must match exactly           |
| `AMD_WAIT_TIMEOUT_SECONDS`      | default `25` |                    |                                                                           |
| `REDIS_URL`                     | default `redis://localhost:6379` |     |                                                                |
| `MAX_CONCURRENT_CALLS`          | default `5` |                     | Matches LiveKit free-tier's concurrent-session cap — raise only after upgrading the LiveKit plan |
| `CALL_SLOT_LEASE_SECONDS`       | default `700` |                   |                                                                           |
| `CALL_QUEUE_WAIT_TIMEOUT_SECONDS` | default `300` |                |                                                                           |
| `LIVEKIT_URL`                   | ✅        |                       | `wss://<project>.livekit.cloud`                                        |
| `LIVEKIT_API_KEY`               | ✅        |                       |                                                                           |
| `LIVEKIT_API_SECRET`            | ✅        |                       |                                                                           |
| `LIVEKIT_AGENT_NAME`            | default `umojee-emergency-agent` |     | Must match `livekit-agent`'s own value                                  |
| `LIVEKIT_OUTBOUND_TRUNK_ID`     | ✅        |                       | LiveKit's own trunk id (`ST_...`), from `scripts/setup-telnyx-*.js`     |
| `TELNYX_API_KEY`                | ✅ (setup scripts only) |         | The running service never calls Telnyx directly                         |
| `TELNYX_OUTBOUND_VOICE_PROFILE_ID` | ✅ (setup scripts only) |     |                                                                           |
| `TELNYX_DEV_NUMBER_1`/`_2`      | ✅        |                       | Real Telnyx numbers, used as outbound caller ID (rotated by attempt number) |
| `AFRICASTALKING_USERNAME`/`_API_KEY`/`_SENDER_ID` | optional |     | SMS fallback when all call attempts fail — omit to disable it entirely  |
| `GEOCODING_API_KEY`             | optional  |                       | Only used if a dispatch request has raw lat/long and no description yet |
| `TELNYX_EXISTING_NUMBER`, `TELNYX_SIP_CONNECTION_USERNAME`/`_PASSWORD`, `LIVEKIT_SIP_URI` |  | ✅ | One-time trunk-setup script inputs only, never read by the running service |

### `services/livekit-agent/.env`

| Variable                    | Required? | Local-testing only? | Notes                                                       |
|-------------------------------|:---------:|:---------------------:|-----------------------------------------------------------------|
| `LIVEKIT_URL`/`_API_KEY`/`_API_SECRET` | ✅ |               | Same LiveKit Cloud project as the orchestrator                  |
| `LIVEKIT_AGENT_NAME`         | default `umojee-emergency-agent` |  | Must match the orchestrator's value                              |
| `GROQ_API_KEY`               | ✅        |                       | STT/LLM/TTS all route through Groq                               |
| `AGENT_TTS_VOICE`            | default `hannah` |                |                                                                    |
| `BACKEND_AMD_CALLBACK_URL`   | ✅        |                       | Orchestrator's `/webhooks/agent/amd-result`, reachable from this service |
| `AGENT_CALLBACK_SECRET`      | ✅        |                       | Must match the orchestrator's value exactly                      |
| `LOG_LEVEL`                  | default `INFO` |                  |                                                                    |

### Not needed for production at all (local Linphone-softphone testing scaffolding only)

`TELNYX_LINPHONE_SIP_USERNAME`, `TELNYX_LINPHONE_SIP_PASSWORD`,
`TELNYX_INBOUND_NUMBER` — these exist only to route a test call to a
Linphone softphone during local development (avoiding real per-minute PSTN
costs while iterating). In production, real trusted-contact phone numbers
are dialed directly — delete these once local testing against Linphone is
no longer needed.
