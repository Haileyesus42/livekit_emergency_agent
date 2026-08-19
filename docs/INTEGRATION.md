# Integrating into backend-main

This repo is a standalone, integration-ready pair of services meant to
eventually run alongside `backend-main`'s `services/`, replacing its current
VAPI/Dograh emergency voice calling with a LiveKit-based agent. **Nothing in
`backend-main` has been touched to produce this doc** — it's a plan to
execute later, not a change already made.

## What backend-main already has (don't rebuild it)

`backend-main` has a working, deterministic Emergency SOS system:

```
Mobile app --JWT--> services/api (Wisper contacts, ClientUser)
                       |
                       | forwardEmergency (aiProxy.ts) — enriches with
                       | user + contacts, adds trusted headers
                       v
                services/ai-concierge/server/emergency_routes.py
                       |
                       | _send_voice() --> VAPI or Dograh (EMERGENCY_VOICE_PROVIDER)
                       | _send_whatsapp() --> Twilio
                       v
                  contact notified
```

This system already owns: emergency-contact storage (`Wisper` model), user
identity (`ClientUser`), JWT auth, rate limiting, and WhatsApp notification.
**None of that is duplicated here.** What this repo adds is the one piece
that doesn't exist yet: the actual voice call, via LiveKit instead of
VAPI/Dograh, plus the retry/AMD/concurrency orchestration LiveKit doesn't
give you for free the way VAPI/Dograh do as hosted platforms.

## Target end state

Per an explicit product decision: **LiveKit replaces VAPI/Dograh entirely**,
not a third option alongside them. `EMERGENCY_VOICE_PROVIDER`'s `vapi`/
`dograh` branches and their API wrappers (`VAPIServiceAgent`/
`DograhServiceAgent`) are meant to be deleted once this is validated in
production, not kept as a fallback.

## The two services

```
emergency_livekit/services/
  livekit-orchestrator/   Node/Express — retry across contacts, AMD
                           handling, concurrency queue (Redis), SMS
                           fallback. Owns its own small Postgres audit
                           trail (call attempts, event status log) — NOT
                           user/contact/medical data, that stays in
                           backend-main's MongoDB.
  livekit-agent/           Python/livekit-agents — the actual voice agent
                           that gets dispatched into the call: AMD, a
                           staged opening/briefing/closing conversation,
                           Groq STT/LLM/TTS.
```

`livekit-orchestrator` is the only one `ai-concierge` talks to directly.
`livekit-agent` is dispatched by `livekit-orchestrator` via LiveKit's own
agent-dispatch API — `ai-concierge` never talks to it directly.

## The integration point: `emergency_routes.py::_send_voice()`

Add a `livekit` branch (or replace the function body once VAPI/Dograh are
removed) that POSTs to `livekit-orchestrator`'s one endpoint, using the same
trusted-header pattern `ai-concierge` already sends when it calls back into
Node (`_publish_node_journey_notification`'s `x-internal-event-token`
usage) — just pointed at a new service instead of at Node.

### Request

```
POST http://<livekit-orchestrator-host>:3000/dispatch
Content-Type: application/json
x-umojee-auth-verified: clientprotect
x-umojee-user-id: <ClientUser._id>
x-internal-event-token: <shared secret — same INTERNAL_EVENT_TOKEN/AI_NODE_EVENT_TOKEN backend-main already uses>
```

```json
{
  "requestId": "<the same request_id/idempotency key emergency_routes.py already generates>",
  "userId": "<ClientUser._id>",
  "triggerSource": "wake_word",
  "triggeredAt": "2026-08-19T10:15:00.000Z",
  "location": { "latitude": 11.5821, "longitude": 37.3689, "recordedAt": "2026-08-19T10:14:50.000Z" },
  "user": { "fullName": "Abebe Kebede", "preferredLanguage": "en" },
  "medical": {
    "bloodType": "O+",
    "allergies": ["penicillin"],
    "medications": ["metformin 500mg"],
    "conditions": ["type 2 diabetes"],
    "emergencyNotes": "Wears prescription glasses."
  },
  "contacts": [
    { "id": "<Wisper contact _id, optional>", "fullName": "Tigist Kebede", "phoneNumber": "+251922345678", "relationship": "sister", "priority": 1 }
  ]
}
```

`contacts` should be the same array `_send_voice()` already has on hand from
the `Wisper` document forwarded by `forwardEmergency` — no new data source
needed, just reshape what's already in the request payload it receives today.

### Response

```json
{ "eventId": "uuid", "status": "accepted" }
```

Returned synchronously (202) the moment the event is durably recorded —
same async-after-ack pattern `_send_voice()` already uses for VAPI/Dograh.
The actual call (and any retry to the next contact) happens after this
response, off the request/response cycle. There is currently no completion
callback back to `ai-concierge`; if one is wanted (e.g. to update the
`EmergencyAlert` row with a final outcome), that's a follow-up, not
something this repo assumes today — flag it before relying on it.

### Python-side auth headers (mirrors Node's `getAiProxyAuthHeaders`)

```python
def get_livekit_orchestrator_headers(user_id: str) -> dict[str, str]:
    token = os.getenv("INTERNAL_EVENT_TOKEN") or os.getenv("AI_NODE_EVENT_TOKEN")
    if not token:
        raise RuntimeError("Node-to-orchestrator authentication is not configured")
    return {
        "x-umojee-auth-verified": "clientprotect",
        "x-umojee-user-id": user_id,
        "x-internal-event-token": token,
    }
```

## What changed in this repo to get here

- Dropped the local `users`/`emergency_contacts`/`medical_profiles`/
  `location_history` tables entirely — they duplicated `ClientUser`/`Wisper`.
  The orchestrator's Postgres now holds only its own call-orchestration
  audit trail (`emergency_events`, `emergency_event_status_log`,
  `call_attempts`, `sms_fallback_log`), with user/contact/medical data
  stored as a JSONB snapshot of whatever the dispatch request included —
  not as normalized rows with local foreign keys.
- Replaced the mobile-app-facing `/webhooks/emergency/sos` (HMAC-signed)
  with `/dispatch` (trusted-header auth, matching backend-main's existing
  Node↔Python trust pattern exactly).
- Deleted the now-dead mobile location-ping webhook and its table — the
  mobile app already moved to a one-time location snapshot sent with the
  SOS trigger itself, not periodic pings.
- Renamed `agent/` → `services/livekit-agent`, `backend/` →
  `services/livekit-orchestrator`, matching backend-main's `services/<name>`
  layout so the directories can eventually be copied over largely as-is.
- Added Dockerfiles mirroring `services/api` (Node) and `services/ai-concierge`
  (Python) conventions: non-root user, healthcheck, same base images.

## What's deliberately NOT done here

- **`backend-main` itself has not been touched.** Wiring the `livekit`
  branch into `_send_voice()`, adding the CI jobs, and deploying either
  service happens in that repo, as a separate, explicit piece of work.
- **No Python port of the orchestration logic.** `livekit-orchestrator`
  stays a small standalone Node service, the same way `pet_travel_platform`
  is a standalone Python service today — it's one more independently
  deployed service, not a new pattern for this codebase. If reducing the
  Node footprint back to just `services/api` becomes a real priority later,
  porting `livekit-orchestrator`'s retry/AMD/queue logic into a new Python
  module inside `ai-concierge` is the natural next step — deliberately
  deferred, not started.
- **No CI/nginx changes** — see `docs/DEPLOYMENT.md` for what those would
  look like when this is actually deployed.
