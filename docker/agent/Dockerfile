FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    AGENT_DATA_DIR=/data

RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates gnupg \
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements-agent.txt /app/requirements-agent.txt
RUN pip install --no-cache-dir -r /app/requirements-agent.txt

RUN npm init -y >/dev/null && npm install playwright@1.49.0 \
 && npx playwright install --with-deps chromium

COPY backend /app/backend
COPY scripts/agent_worker.py scripts/agent_preview.mjs scripts/serve_studio.py /app/scripts/
COPY frontend/dist /app/frontend/dist

RUN useradd -m -u 10001 agent && mkdir -p /data && chown agent:agent /data
USER agent

CMD ["python", "scripts/agent_worker.py"]
