"""Reports the agent's answering-machine-detection verdict back to the
Node backend, which is blocked waiting on it (see
backend/src/orchestrator/handleEmergency.js's waitForAmdResult call) to
decide whether to treat this attempt as reached or escalate to the next
contact. Best-effort: a failed report just means the backend falls back to
its own timeout (defaults to assuming human — see the orchestrator).
"""

from __future__ import annotations

import logging
import os
from typing import Any

import aiohttp

logger = logging.getLogger("umojee-emergency-agent")


async def report_amd_result(context: dict[str, Any], verdict: Any) -> None:
    callback_url = os.getenv("BACKEND_AMD_CALLBACK_URL")
    secret = os.getenv("AGENT_CALLBACK_SECRET")
    attempt_id = context.get("attemptId")

    if not callback_url or not secret or not attempt_id:
        logger.warning(
            "Skipping AMD callback — missing BACKEND_AMD_CALLBACK_URL, AGENT_CALLBACK_SECRET, or attemptId"
        )
        return

    payload = {
        "attemptId": attempt_id,
        "category": verdict.category.value,
        "reason": verdict.reason,
        "transcript": verdict.transcript,
    }

    try:
        async with aiohttp.ClientSession() as http:
            async with http.post(
                callback_url,
                json=payload,
                headers={"Authorization": f"Bearer {secret}"},
                timeout=aiohttp.ClientTimeout(total=5),
            ) as resp:
                if resp.status != 200:
                    body = await resp.text()
                    logger.warning("AMD callback returned status %s: %s", resp.status, body)
    except Exception:
        logger.warning("Failed to report AMD result to backend", exc_info=True)
