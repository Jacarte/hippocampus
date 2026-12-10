# Version is passed from VERSION file via build.sh (--build-arg VERSION=...)
ARG VERSION=dev
FROM python:3.11-slim as builder

WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends \
  build-essential \
  libpq-dev \
  && rm -rf /var/lib/apt/lists/*

COPY server/requirements.txt .

RUN pip install --user --no-cache-dir -r requirements.txt



FROM python:3.11-slim

ARG VERSION=dev
LABEL org.opencontainers.image.version="${VERSION}"

WORKDIR /app

ENV PYTHONUNBUFFERED=1 \
  PYTHONDONTWRITEBYTECODE=1 \
  PATH=/root/.local/bin:$PATH

RUN apt-get update && apt-get install -y --no-install-recommends \
  curl \
  libpq5 \
  libpq-dev \
  build-essential \
  && rm -rf /var/lib/apt/lists/*

COPY --from=builder /root/.local /root/.local

RUN pip install --no-cache-dir psycopg[pool]

COPY server/server.py .
COPY server/api_models*.py ./
COPY server/routes_*.py ./
COPY server/tests ./tests
COPY server/services ./services

RUN mkdir -p /var/lib/mem0 && \
  chmod 755 /var/lib/mem0

EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=10s --start-period=45s --retries=3 \
  CMD curl -f http://localhost:8000/health || exit 1

CMD ["python", "server.py"]
