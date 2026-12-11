FROM node:22-bookworm-slim
ENV DEBIAN_FRONTEND=noninteractive PYTHONUNBUFFERED=1 PLAYWRIGHT_BROWSERS_PATH=/opt/browsers PATH=/opt/venv/bin:$PATH
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/venv && pip install --no-cache-dir 'reverse-api-engineer[manual]==0.17.0' && playwright install --with-deps chromium && reverse-api-engineer --version
RUN mkdir -p /app /home/node/.reverse-api && chown -R node:node /app /home/node/.reverse-api
WORKDIR /app
COPY server.py .
USER node
ENV HOME=/home/node
EXPOSE 8080
CMD ["python", "server.py"]
