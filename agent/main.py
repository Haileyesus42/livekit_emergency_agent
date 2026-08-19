import logging
import os

from dotenv import load_dotenv
from livekit import rtc
from livekit.agents import (
    AMD,
    AgentSession,
    AMDCategory,
    JobContext,
    JobProcess,
    RoomInputOptions,
    RoomOutputOptions,
    WorkerOptions,
    cli,
)
from livekit.plugins import noise_cancellation, openai, silero

# Not exported from the top-level livekit.agents package — only reachable via
# this internal path. Used to shorten AMD's no-speech timeout below.
from livekit.agents.voice.amd.detector import DetectionOptions

from amd_report import report_amd_result
from context import parse_job_metadata
from conversation_flow import build_opening_agent
from groq_tts import GroqTTS

load_dotenv()

logging.basicConfig(level=os.getenv("LOG_LEVEL", "INFO"))
logger = logging.getLogger("umojee-emergency-agent")

# Machine categories where we skip the greeting entirely and hang up rather
# than leave a message — matches the explicit requirement to detect
# voicemail and move on to the next contact, not to leave a voicemail.
MACHINE_AMD_CATEGORIES = {AMDCategory.MACHINE_IVR, AMDCategory.MACHINE_VM, AMDCategory.MACHINE_UNAVAILABLE}

# STT/LLM go through Groq's OpenAI-compatible endpoint via openai.STT/.LLM's
# base_url param (verified exact model IDs against console.groq.com/docs).
# TTS uses a small direct client (groq_tts.py) instead of openai.TTS —
# confirmed via a real 400 that the plugin unconditionally sends a
# `stream_format` field Groq's API rejects outright, with no built-in code
# path that omits it.
GROQ_BASE_URL = "https://api.groq.com/openai/v1"
GROQ_STT_MODEL = "whisper-large-v3-turbo"
GROQ_LLM_MODEL = "openai/gpt-oss-120b"  # OpenAI's own open-weight model, hosted on Groq
GROQ_TTS_MODEL = "canopylabs/orpheus-v1-english"


def prewarm(proc: JobProcess) -> None:
    # Loading the VAD model is the slow part of startup — do it once per
    # worker process, not per call.
    proc.userdata["vad"] = silero.VAD.load()


async def entrypoint(ctx: JobContext) -> None:
    # `lk agent console` / `main.py console` runs the entrypoint against a
    # locally-simulated "fake" job with no real metadata — letting a
    # developer override it with realistic test data via CONSOLE_TEST_METADATA
    # is what makes it possible to test the agent's actual conversation
    # (real name, medical info, location) without placing a real call.
    raw_metadata = ctx.job.metadata
    if ctx.is_fake_job() and os.getenv("CONSOLE_TEST_METADATA"):
        raw_metadata = os.getenv("CONSOLE_TEST_METADATA")

    context = parse_job_metadata(raw_metadata)
    event_id = context.get("eventId", "unknown")
    attempt_number = context.get("attemptNumber", "unknown")

    logger.info("Starting emergency agent | event=%s attempt=%s", event_id, attempt_number)

    await ctx.connect()

    groq_api_key = os.getenv("GROQ_API_KEY")

    # Shared with AMD below so answering-machine classification uses the same
    # stack as the rest of the call, rather than AMD silently falling back to
    # LiveKit's hosted inference gateway (a different provider/cost surface)
    # when running on LiveKit Cloud.
    stt = openai.STT(model=GROQ_STT_MODEL, base_url=GROQ_BASE_URL, api_key=groq_api_key)
    # gpt-oss-120b is a reasoning model — by default it spends a chunk of its
    # token budget "thinking" before answering (measured ~3.5x slower time-
    # to-first-token at default effort vs "low" in testing). The questions
    # this agent answers are simple factual lookups against a fixed context,
    # not tasks that benefit from deep reasoning, so minimizing that latency
    # matters more here than reasoning depth — this is a live phone call.
    llm = openai.LLM(model=GROQ_LLM_MODEL, base_url=GROQ_BASE_URL, api_key=groq_api_key, reasoning_effort="low")
    tts = GroqTTS(
        model=GROQ_TTS_MODEL,
        voice=os.getenv("AGENT_TTS_VOICE", "hannah"),
        base_url=GROQ_BASE_URL,
        api_key=groq_api_key,
    )

    # Default min_delay (0.5s) is tuned for streaming STT — Groq's Whisper
    # endpoint is REST/batch, so a normal mid-sentence pause was enough to
    # commit the turn before the full utterance had even been sent for
    # transcription, splitting real sentences into fragments (confirmed via
    # a real call log: "Oh" / "Hello." logged as two separate final turns
    # for what was almost certainly one utterance, plus a framework warning
    # — "transcript arrives after turn has been committed... consider
    # raising min_delay to accommodate a slow stt" — logged on the same
    # call). Raised to give the batch round-trip room to land before the
    # turn is finalized.
    session = AgentSession(
        vad=ctx.proc.userdata["vad"],
        stt=stt,
        llm=llm,
        tts=tts,
        turn_handling={"endpointing": {"min_delay": 0.8, "max_delay": 4.0}},
    )

    # Staged conversation (opening -> briefing -> closing), adapted from a
    # Dograh workflow the user designed — see conversation_flow.py. The
    # opening stage stays silent until speak_greeting() is called explicitly
    # below (after AMD confirms a human answered), rather than speaking on
    # session.start() like a normal Agent would.
    agent = build_opening_agent(ctx, context, event_id)

    await session.start(
        agent=agent,
        room=ctx.room,
        # BVCTelephony is tuned for narrowband SIP/PSTN audio specifically
        # (vs. BVC for regular mic input) — matches this call path exactly,
        # and directly targets the "background noise garbling transcripts"
        # symptom confirmed via real call logs (e.g. "This is the most key
        # of..." for what was presumably a clean question).
        room_input_options=RoomInputOptions(noise_cancellation=noise_cancellation.BVCTelephony()),
        room_output_options=RoomOutputOptions(),
    )

    # Diagnostic instrumentation: direct visibility into whether the callee's
    # audio is reaching VAD/STT at all after the greeting, rather than
    # inferring it from silence in the logs (see the "agent never replies"
    # report this was added to investigate).
    session.on(
        "user_state_changed",
        lambda ev: logger.info("user_state_changed | event=%s %s -> %s", event_id, ev.old_state, ev.new_state),
    )
    session.on(
        "agent_state_changed",
        lambda ev: logger.info("agent_state_changed | event=%s %s -> %s", event_id, ev.old_state, ev.new_state),
    )
    session.on(
        "user_input_transcribed",
        lambda ev: logger.info("user_input_transcribed | event=%s final=%s text=%r", event_id, ev.is_final, ev.transcript),
    )

    # Console mode simulates a local mic/speaker "participant" directly, not
    # a real SIP join — waiting for a SIP participant (and running AMD
    # against a call that doesn't exist) would just hang forever, so both
    # are skipped for fake jobs and the agent goes straight to the greeting.
    if not ctx.is_fake_job():
        # The agent is dispatched into the room before the SIP call is placed
        # (see backend/src/services/outboundCallService.js), so it's already
        # live here. It must still wait for the dialed-out contact to
        # actually join before speaking — greeting an empty room helps no one.
        try:
            participant = await ctx.wait_for_participant(kind=rtc.ParticipantKind.PARTICIPANT_KIND_SIP)
            logger.info("SIP participant joined | event=%s identity=%s", event_id, participant.identity)
        except Exception:
            logger.warning("No SIP participant joined | event=%s", event_id, exc_info=True)
            return

        # Classify the callee's greeting before saying anything. AMD
        # internally defers real audio processing until the SIP leg reports
        # callStatus == "active" (i.e. actually answered), so entering it
        # here — right after confirming the SIP participant joined, but
        # before we've said a word — is timing-safe even though we didn't
        # place the SIP call ourselves.
        #
        # Deliberately NOT passing stt= here (confirmed via a real crash):
        # AMD's own code calls stt.stream() unconditionally when an STT is
        # given, bypassing the normal capability check — Groq's Whisper
        # endpoint is REST-batch-only (no realtime/streaming websocket API
        # exists), so that call always fails for it. Omitting stt= makes AMD
        # fall back to its documented behavior of reusing the session's own
        # transcript stream instead, which already handles our batch STT
        # correctly through the framework's normal (non-bypass) path.
        # Default no_speech_threshold is 10s. Cut to 4s first (real observed
        # gap dropped from 15-21s to ~10s), then cut further here — the
        # remaining ~6s is SIP join/answer + AMD's own settle overhead, not
        # this value, but the user still wants this pushed as low as it can
        # go. 1.5s is close to the floor: below this VAD/STT don't have time
        # to register even a fast "hello" before AMD gives up on the
        # no-speech path and falls back to "uncertain" (which the backend
        # already treats as "proceed as human"). That's an explicit tradeoff
        # — an occasional real voicemail may get a spoken message instead of
        # a clean hangup-and-retry-next-contact — accepted because these are
        # known trusted contacts in an actual emergency, where speed matters
        # more than AMD's detection patience.
        async with AMD(
            session,
            llm=llm,
            participant_identity=participant.identity,
            detection_options=DetectionOptions(no_speech_threshold=1.5),
        ) as detector:
            verdict = await detector.execute()

        logger.info(
            "AMD verdict | event=%s attempt=%s category=%s reason=%s",
            event_id,
            attempt_number,
            verdict.category.value,
            verdict.reason,
        )
        await report_amd_result(context, verdict)

        if verdict.category in MACHINE_AMD_CATEGORIES:
            logger.info("Voicemail/IVR detected | event=%s — ending call, backend will try the next contact", event_id)
            await ctx.delete_room()
            return

    # The contact can hang up (or the call can fail to truly connect) in the
    # gap between AMD settling and here — confirmed via a real crash where
    # RoomInputOptions.close_on_disconnect had already torn the session down
    # by the time this ran, and session.say() raised RuntimeError("AgentSession
    # isn't running"), taking the whole job down with an unhandled exception.
    # Nothing was lost by that (the call was already over either way), but it
    # shouldn't crash — check first instead of letting it raise.
    if not ctx.is_fake_job() and not ctx.room.remote_participants:
        logger.info("Contact disconnected before the greeting could be spoken | event=%s", event_id)
        return

    # Safety-critical opening line, spoken verbatim via TTS rather than left
    # to the LLM to generate — no risk of paraphrasing. Everything after
    # this (identity/permission, then briefing, then closing) is driven by
    # the staged conversation in conversation_flow.py via agent handoffs.
    await agent.speak_greeting()


if __name__ == "__main__":
    cli.run_app(
        WorkerOptions(
            entrypoint_fnc=entrypoint,
            prewarm_fnc=prewarm,
            agent_name=os.getenv("LIVEKIT_AGENT_NAME", "umojee-emergency-agent"),
        )
    )
