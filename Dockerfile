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

# spaCy model for mem0 entity linking (and lemmatized BM25). Pure-Python wheel, so the same file
# serves linux/amd64 and linux/arm64. Pinned to the spacy 3.8 line that this model targets.
RUN pip install --user --no-cache-dir --no-deps \
  https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl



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
