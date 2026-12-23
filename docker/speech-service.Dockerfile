# syntax=docker/dockerfile:1.7

# `speech-service` — local Whisper on the CPU.
#
# Its stages: a build-args gate, the locked dependencies, the pinned Whisper
# model, and the runtime.
#
#     docker build -f docker/speech-service.Dockerfile \
#       --build-arg GIT_SHA="$(git rev-parse HEAD)" \
#       --build-arg BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
#       -t synapsedesk/speech-service .

# The same pinned base as rag-service's image.
ARG PYTHON_VERSION=3.12.14-slim-trixie

# --------------------------------------------------------------- build-args gate
# First and dependency-free, so a missing arg fails in seconds.
FROM busybox:1.37 AS build-args
ARG GIT_SHA
ARG BUILD_TIME
RUN test -n "$GIT_SHA" \
  || (echo 'GIT_SHA build arg is required — an image that cannot identify itself must not ship' \
      && false)
RUN test -n "$BUILD_TIME" || (echo 'BUILD_TIME build arg is required' && false)

# --------------------------------------------------------------- deps
# From the hashed lock, wheels only (`npm run lock:py` regenerates it).
FROM python:${PYTHON_VERSION} AS deps
WORKDIR /app
COPY services/speech-service/requirements.lock ./
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --prefix=/install --require-hashes --only-binary :all: \
      -r requirements.lock

# --------------------------------------------------------------- model
# The production model, pinned by revision and per-file checksum
# (`models.py`): never downloaded at run time, and bytes that aren't the
# pinned ones fail this build. Standard library only.
FROM python:${PYTHON_VERSION} AS whisper-model
COPY services/speech-service/speech_service/models.py /fetch/speech_service/models.py
RUN python /fetch/speech_service/models.py /models small

# --------------------------------------------------------------- runtime
FROM python:${PYTHON_VERSION} AS runtime
WORKDIR /app

ARG GIT_SHA
ARG BUILD_TIME
ARG APP_VERSION=2.0.0
# Forces the gate into this image's graph: BuildKit prunes an unreferenced stage.
COPY --from=build-args /bin/true /tmp/.build-args-checked

ENV BUILD_SHA=$GIT_SHA \
    BUILD_TIME=$BUILD_TIME \
    APP_VERSION=$APP_VERSION \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

# glibc keeps a heap per thread, and freed audio and decoder buffers stay in
# each: two heaps hold the process's peak about 100 MB lower (measured
# 2026-12-23: 1,349 MB against 1,420 to 1,486 MB).
ENV MALLOC_ARENA_MAX=2

# Sound because the service starts with `python -m`: no console script carries
# a `#!/install/bin/python` shebang.
COPY --from=deps /install /usr/local
COPY services/speech-service/speech_service ./speech_service
# Beside the package, where `models.MODEL_DIR` reads it: `/app/.models`.
COPY --from=whisper-model /models ./.models

# Non-root; the Python base image has no unprivileged user of its own.
RUN useradd --system --create-home --uid 10001 speech
USER speech

# `python -m`, so the process is PID 1 and receives SIGTERM directly.
CMD ["python", "-m", "speech_service.bootstrap"]
