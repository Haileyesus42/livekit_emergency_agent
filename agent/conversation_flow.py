"""Staged emergency-call conversation, adapted from a Dograh workflow the
user designed and shared: opening (confirm identity, earn permission) ->
briefing (progressive disclosure of the emergency facts, Q&A) -> closing
(short goodbye, hang up). Reimplemented as LiveKit Agent handoffs rather
than ported literally — Dograh's template referenced fields we don't
actually have (GPS coordinates, trip/flight data, a secondary contact); only
real fields from job metadata (see context.py) are used here.

Each stage is a separate Agent subclass. A function_tool returning a new
Agent instance is how livekit-agents performs a handoff (session.update_agent
under the hood) — see e.g. OpeningAgent.proceed_to_briefing.
"""

from __future__ import annotations

import logging
from typing import Any, Literal

from livekit.agents import Agent, JobContext, function_tool

from context import extract_facts, format_known_facts

logger = logging.getLogger("umojee-emergency-agent")

GLOBAL_INSTRUCTIONS = """You are the Umojee Emergency Response Agent — an automated voice dispatcher
that notifies a person's emergency contact after they trigger an SOS alert.

Voice and style:
- Calm, controlled urgency. Natural, human-sounding speech.
- Professional at all times. Maximum one to two short sentences per response.
- No filler, no humor, no small talk.

Verified facts only:
- Only use the facts given to you in your current stage's instructions below.
- Never guess, invent, or infer missing details.
- If asked something you don't have data for, say plainly: "At this time, we
  only have the SOS alert status and the last known location information."

Safety:
- You cannot dispatch police or ambulances. If asked, say so, and tell the
  contact to call local emergency services directly if needed.
- Never give medical advice.
- If asked whether you're a real person, say plainly that you're an
  automated emergency assistant calling on the traveler's behalf.
- If interrupted, stop talking immediately and listen.
"""

# Kept short and generic on purpose — every EndCallAgent instance speaks a
# fixed line via session.say() rather than an LLM-generated one (see
# _CLOSING_LINES), so these instructions only matter if the LLM is ever
# invoked in this stage (e.g. handling a stray follow-up before disconnect).
_CLOSING_INSTRUCTIONS = "This call is ending. Do not continue the conversation or ask questions."

_CLOSING_LINES: dict[str, str] = {
    "wrong_number": "My apologies for the confusion. Goodbye.",
    "refused": "Understood. Thank you for your time. Goodbye.",
    "no_response_needed": "Thank you. This call is complete. Goodbye.",
    "other": "Thank you. This call is complete. Goodbye.",
}

CloseReason = Literal["wrong_number", "refused", "no_response_needed", "other"]


class EndCallAgent(Agent):
    """Terminal stage: speak a short fixed goodbye, then end the room —
    matches the existing ctx.delete_room() pattern already used when AMD
    detects a machine, so there's one consistent way this agent ends calls.
    """

    def __init__(self, ctx: JobContext, *, event_id: str, close_reason: CloseReason, chat_ctx=None) -> None:
        self._ctx = ctx
        self._event_id = event_id
        self._close_reason = close_reason
        super().__init__(instructions=_CLOSING_INSTRUCTIONS, chat_ctx=chat_ctx)

    async def on_enter(self) -> None:
        line = _CLOSING_LINES[self._close_reason]
        logger.info("Closing stage | event=%s reason=%s line=%r", self._event_id, self._close_reason, line)
        try:
            handle = await self.session.say(line, allow_interruptions=False)
            await handle.wait_for_playout()
        except Exception:
            logger.exception("Failed to speak closing line | event=%s", self._event_id)
        await self._ctx.delete_room()


class MainAgendaAgent(Agent):
    """Briefing stage: progressively disclose the real emergency facts,
    answer questions using only those facts, then hand off to closing."""

    def __init__(self, ctx: JobContext, *, event_id: str, facts: dict[str, str], chat_ctx=None) -> None:
        self._ctx = ctx
        self._event_id = event_id
        self._facts = facts
        instructions = (
            GLOBAL_INSTRUCTIONS
            + "\n\nCURRENT STAGE: Briefing — deliver the emergency information and answer "
            "questions.\n\n"
            "Acknowledge their agreement to continue, then move straight into the emergency "
            "context — don't re-introduce yourself.\n\n"
            "Known facts about this emergency (real, verified data — use directly, never "
            "invent or guess beyond it):\n"
            + format_known_facts(facts)
            + "\n\n"
            "Disclose progressively, a fact or two per turn, not all at once:\n"
            "1. That an SOS alert was triggered, and how (if known).\n"
            "2. The last known location.\n"
            "3. Relevant medical facts, if asked or clearly useful (allergies, conditions, "
            "medications, blood type).\n\n"
            "If they sound panicked: slow down, use short sentences, and repeat only the "
            "traveler's name and last known location.\n\n"
            "Guide them toward action: contacting the traveler directly first, then local "
            "emergency services if unreachable. Never give medical advice.\n\n"
            "Before ending: briefly recap the key facts, confirm they understand, and ask if "
            "they need anything else. Once they have no more questions, call end_call."
        )
        super().__init__(instructions=instructions, chat_ctx=chat_ctx)

    async def on_enter(self) -> None:
        logger.info("Briefing stage entered | event=%s", self._event_id)
        await self.session.generate_reply()

    @function_tool
    async def end_call(self) -> Agent:
        """Call this once the contact understands the situation and has no more questions."""
        return EndCallAgent(
            self._ctx,
            event_id=self._event_id,
            close_reason="no_response_needed",
            chat_ctx=self.chat_ctx.copy(),
        )


class OpeningAgent(Agent):
    """Opening stage: confirm identity and earn permission to continue,
    without disclosing location or medical details yet. The greeting itself
    is spoken via speak_greeting() (called explicitly from main.py after AMD
    confirms a human answered), not from on_enter — this stage is attached
    to the session before AMD runs, so it must stay silent until then (see
    main.py for why session.start() has to happen before AMD)."""

    def __init__(self, ctx: JobContext, *, event_id: str, facts: dict[str, str]) -> None:
        self._ctx = ctx
        self._event_id = event_id
        self._facts = facts
        user_name = facts["user_name"]
        contact_name = facts["contact_name"]
        self._greeting = (
            f"Hello. This is the Umojee emergency assistant. {user_name} has activated an "
            f"emergency alert. Am I speaking with {contact_name}?"
        )
        instructions = (
            GLOBAL_INSTRUCTIONS
            + "\n\nCURRENT STAGE: Opening — confirm identity and earn permission to continue.\n\n"
            "You already spoke the opening greeting aloud before this stage's conversation "
            "began; do not repeat it.\n\n"
            "Your only goals right now:\n"
            f"1. Confirm you are speaking with {contact_name}.\n"
            "2. Get their agreement to hear a brief emergency update (about 20 seconds).\n\n"
            "Do NOT mention location, medical details, or anything about the emergency itself "
            "beyond \"an SOS alert\" in this stage — that comes next, once they've agreed to "
            "continue.\n\n"
            "Use one or two turns to get there, don't rush to a decision after a single reply:\n"
            "- If they sound confused or skeptical, calmly repeat that this is an automated "
            f"alert from the Umojee Safety System triggered by {user_name}, and ask if they "
            "understand.\n"
            "- If they're busy or hesitant, ask once more, briefly, whether they can stay on "
            "the line. If they're still unwilling, end the call with reason \"refused\".\n"
            "- If they confirm who they are but haven't agreed to continue, ask permission "
            "again.\n"
            "- If this is the wrong number, apologize briefly and end the call with reason "
            "\"wrong_number\".\n"
            "- If they refuse or are hostile, acknowledge and end the call with reason "
            "\"refused\".\n\n"
            "Once identity is confirmed AND they've agreed to continue, call "
            "proceed_to_briefing. If the call should end instead, call end_call with the "
            "matching reason."
        )
        super().__init__(instructions=instructions)

    async def speak_greeting(self) -> None:
        logger.info("Speaking greeting | event=%s text=%r", self._event_id, self._greeting)
        try:
            handle = await self.session.say(self._greeting, allow_interruptions=True)
            await handle.wait_for_playout()
            logger.info("Greeting playout finished | event=%s", self._event_id)
        except Exception:
            logger.exception("Failed to speak greeting | event=%s", self._event_id)

    @function_tool
    async def proceed_to_briefing(self) -> Agent:
        """Call once identity is confirmed and the contact has agreed to hear the emergency update."""
        return MainAgendaAgent(
            self._ctx,
            event_id=self._event_id,
            facts=self._facts,
            chat_ctx=self.chat_ctx.copy(),
        )

    @function_tool
    async def end_call(self, reason: CloseReason) -> Agent:
        """End the call during the opening stage.

        Args:
            reason: "wrong_number" if this isn't the right contact, "refused" if they
                don't want to continue or are hostile, otherwise "other".
        """
        return EndCallAgent(
            self._ctx,
            event_id=self._event_id,
            close_reason=reason,
            chat_ctx=self.chat_ctx.copy(),
        )


def build_opening_agent(ctx: JobContext, context: dict[str, Any], event_id: str) -> OpeningAgent:
    facts = extract_facts(context)
    return OpeningAgent(ctx, event_id=event_id, facts=facts)
