# Mirrors services/ai-concierge's python:3.11-slim base, non-root user, and
# healthcheck pattern for consistency with the rest of backend-main.
FROM python:3.11-slim

WORKDIR /app

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY . .

RUN useradd --system --create-home umoja
USER umoja

# The livekit-agents worker process runs its own internal HTTP server (for
# health/monitoring, not a public API) on this port — a raw TCP check is
# enough to confirm the worker process is alive and accepting connections.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD python -c "import socket; socket.create_connection(('127.0.0.1', 8081), timeout=3)"

CMD ["python", "main.py", "start"]
