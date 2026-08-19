"""Extracts real facts from job metadata for the staged conversation flow.

Kept free of any livekit-agents imports so it can be unit-tested in isolation
from a live room/session.
"""

from __future__ import annotations

import json
import logging
from typing import Any

logger = logging.getLogger("umojee-emergency-agent")


def parse_job_metadata(raw_metadata: str | None) -> dict[str, Any]:
    if not raw_metadata:
        logger.error("Job metadata was empty")
        return {}
    try:
        return json.loads(raw_metadata)
    except json.JSONDecodeError:
        logger.error("Job metadata was not valid JSON: %r", raw_metadata)
        return {}


def extract_facts(context: dict[str, Any]) -> dict[str, str]:
    """Pulls the real, verified facts out of job metadata into plain
    strings ready to drop into prompts. Only fields the backend actually
    sends (see handleEmergency.js / outboundCallService.js) — no invented
    fields like GPS coordinates, trip/flight data, or a secondary contact,
    none of which exist in the real metadata shape.
    """
    user = context.get("user") or {}
    emergency = context.get("emergency") or {}
    medical = context.get("medical") or {}
    contact = context.get("contact") or {}

    return {
        "user_name": user.get("fullName") or "the user",
        "contact_name": contact.get("fullName") or "there",
        "relationship": contact.get("relationship") or "",
        "trigger_source": emergency.get("triggerSource") or "unknown",
        "location": emergency.get("locationDescription") or "",
        "blood_type": medical.get("bloodType") or "",
        "allergies": ", ".join(medical.get("allergies") or []),
        "medications": ", ".join(medical.get("medications") or []),
        "conditions": ", ".join(medical.get("conditions") or []),
        "notes": medical.get("emergencyNotes") or "",
    }


def format_known_facts(facts: dict[str, str]) -> str:
    """Renders `facts` as a bullet list for the briefing stage's
    instructions. Deliberately not used by the opening stage — withholding
    these until the contact has agreed to continue is the point of the
    staged design (see conversation_flow.py)."""
    relationship_clause = f" ({facts['relationship']} of {facts['user_name']})" if facts["relationship"] else ""
    lines = [
        f"- Traveler's full name: {facts['user_name']}",
        f"- You are speaking with: {facts['contact_name']}{relationship_clause}",
        f"- How the emergency was triggered: {facts['trigger_source']}",
        f"- Last known location: {facts['location'] or 'not available'}",
        f"- Blood type: {facts['blood_type'] or 'not on file'}",
        f"- Allergies: {facts['allergies'] or 'none on file'}",
        f"- Medications: {facts['medications'] or 'none on file'}",
        f"- Medical conditions: {facts['conditions'] or 'none on file'}",
        f"- Personal emergency notes from the traveler: {facts['notes'] or 'none'}",
    ]
    return "\n".join(lines)
