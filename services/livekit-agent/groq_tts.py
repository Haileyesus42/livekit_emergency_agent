"""Minimal direct client for Groq's TTS endpoint.

livekit-plugins-openai's TTS wrapper unconditionally sends a `stream_format`
field on every request (confirmed via a real 400 from Groq: "unknown field
`stream_format` in request body") — neither of its two internal code paths
(AudioChunkedStream / SSEChunkedStream) can omit it, and Groq's API rejects
unrecognized fields outright rather than ignoring them, unlike OpenAI's own
API. This bypasses that plugin entirely and talks to Groq's REST endpoint
directly with exactly the fields it accepts (verified via curl before
writing this), implementing just enough of the livekit-agents TTS interface
to plug into AgentSession the same way openai.TTS would.
"""

from __future__ import annotations

import logging
import time

import aiohttp
from livekit.agents import APIConnectOptions, APIConnectionError, APIStatusError, APITimeoutError
from livekit.agents import tts
from livekit.agents.types import DEFAULT_API_CONNECT_OPTIONS

logger = logging.getLogger("umojee-emergency-agent.groq_tts")

SAMPLE_RATE = 24000
NUM_CHANNELS = 1


class GroqTTS(tts.TTS):
    def __init__(self, *, model: str, voice: str, api_key: str, base_url: str = "https://api.groq.com/openai/v1") -> None:
        super().__init__(
            capabilities=tts.TTSCapabilities(streaming=False),
            sample_rate=SAMPLE_RATE,
            num_channels=NUM_CHANNELS,
        )
        self._model = model
        self._voice = voice
        self._api_key = api_key
        self._base_url = base_url

    def synthesize(
        self, text: str, *, conn_options: APIConnectOptions = DEFAULT_API_CONNECT_OPTIONS
    ) -> "GroqChunkedStream":
        return GroqChunkedStream(tts=self, input_text=text, conn_options=conn_options)


class GroqChunkedStream(tts.ChunkedStream):
    def __init__(self, *, tts: GroqTTS, input_text: str, conn_options: APIConnectOptions) -> None:
        super().__init__(tts=tts, input_text=input_text, conn_options=conn_options)
        self._tts: GroqTTS = tts

    async def _run(self, output_emitter: tts.AudioEmitter) -> None:
        url = f"{self._tts._base_url}/audio/speech"
        payload = {
            "model": self._tts._model,
            "input": self.input_text,
            "voice": self._tts._voice,
            "response_format": "wav",  # the one field Groq's Orpheus TTS actually requires
        }
        headers = {"Authorization": f"Bearer {self._tts._api_key}", "Content-Type": "application/json"}

        t0 = time.monotonic()
        logger.info("GroqTTS._run start | chars=%d timeout=%s", len(self.input_text), self._conn_options.timeout)
        try:
            async with aiohttp.ClientSession() as session:
                logger.info("GroqTTS: posting to %s | t=%.2fs", url, time.monotonic() - t0)
                async with session.post(
                    url,
                    json=payload,
                    headers=headers,
                    timeout=aiohttp.ClientTimeout(total=self._conn_options.timeout),
                ) as resp:
                    logger.info("GroqTTS: got response status=%s | t=%.2fs", resp.status, time.monotonic() - t0)
                    if resp.status != 200:
                        body = await resp.text()
                        raise APIStatusError(message=body, status_code=resp.status, request_id=None, body=None)

                    output_emitter.initialize(
                        request_id=resp.headers.get("x-request-id", ""),
                        sample_rate=SAMPLE_RATE,
                        num_channels=NUM_CHANNELS,
                        mime_type="audio/wav",
                    )
                    logger.info("GroqTTS: emitter initialized | t=%.2fs", time.monotonic() - t0)
                    chunk_count = 0
                    total_bytes = 0
                    async for chunk in resp.content.iter_chunked(4096):
                        output_emitter.push(chunk)
                        chunk_count += 1
                        total_bytes += len(chunk)
                    logger.info(
                        "GroqTTS: all chunks pushed | chunks=%d bytes=%d t=%.2fs",
                        chunk_count,
                        total_bytes,
                        time.monotonic() - t0,
                    )
                    output_emitter.flush()
                    logger.info("GroqTTS: flushed | t=%.2fs", time.monotonic() - t0)
        except APIStatusError:
            raise
        except TimeoutError:
            logger.exception("GroqTTS: TimeoutError | t=%.2fs", time.monotonic() - t0)
            raise APITimeoutError() from None
        except aiohttp.ClientError as e:
            logger.exception("GroqTTS: ClientError | t=%.2fs", time.monotonic() - t0)
            raise APIConnectionError() from e
        logger.info("GroqTTS._run returning | t=%.2fs", time.monotonic() - t0)
