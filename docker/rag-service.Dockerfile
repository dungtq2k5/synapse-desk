# syntax=docker/dockerfile:1.7

# `rag-service` — the one Python peer.
#
# Its own file rather than a branch in `node-service.Dockerfile`: the stages
# genuinely differ (pip, not npm; no compile step) and a Dockerfile with an
# `if` in it is a Dockerfile nobody can read.
#
#     docker build -f docker/rag-service.Dockerfile \
#       --build-arg GIT_SHA="$(git rev-parse HEAD)" \
#       --build-arg BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
#       -t synapsedesk/rag-service .

# Pinned to a full version, not `3.12-slim` — a floating tag makes the image a
# function of the pull date (the Node file's ARG documents the measured case).
# Read the new value off the registry when bumping.
ARG PYTHON_VERSION=3.12.14-slim-trixie

# --------------------------------------------------------------- build-args gate
# First stage and dependency-free, so a missing arg fails in seconds rather than
# after pip has resolved the whole dependency tree.
FROM busybox:1.37 AS build-args
ARG GIT_SHA
ARG BUILD_TIME
RUN test -n "$GIT_SHA" \
  || (echo 'GIT_SHA build arg is required — an image that cannot identify itself must not ship' \
      && false)
RUN test -n "$BUILD_TIME" || (echo 'BUILD_TIME build arg is required' && false)

# --------------------------------------------------------------- deps
FROM python:${PYTHON_VERSION} AS deps
WORKDIR /app

# Requirements before source, for the same layer-caching reason as the Node
# image: a change to a servicer must not re-resolve torch.
#
# From the hashed lock, not requirements.txt: every package, transitive ones
# included, is pinned and checked against its hash (`--require-hashes`), and
# only wheels are accepted (`--only-binary :all:`), so no source distribution
# runs setup code at install. `npm run lock:py` regenerates the lock.
COPY services/rag-service/requirements.lock ./
RUN --mount=type=cache,target=/root/.cache/pip \
    pip install --prefix=/install --require-hashes --only-binary :all: \
      -r requirements.lock

# --------------------------------------------------------------- runtime
# The reranker's model, pinned by revision and checksum (`rerank_model.py`):
# the service never downloads it at run time, and an archive that isn't the
# pinned one fails this build. Standard library only, so it runs before any
# dependency is installed.
FROM python:${PYTHON_VERSION} AS rerank-model
WORKDIR /fetch
COPY services/rag-service/rag_service/download.py ./rag_service/
COPY services/rag-service/rag_service/retrieval/rerank_model.py ./rag_service/retrieval/
RUN python -m rag_service.retrieval.rerank_model /models

# The `cl100k_base` encoding a question's embedding is charged by, pinned by
# checksum (`token_encoding.py`) on the same terms as the reranker's model.
FROM python:${PYTHON_VERSION} AS token-encoding
WORKDIR /fetch
COPY services/rag-service/rag_service/download.py services/rag-service/rag_service/token_encoding.py ./rag_service/
RUN python -m rag_service.token_encoding /models

FROM python:${PYTHON_VERSION} AS runtime
WORKDIR /app

ARG GIT_SHA
ARG BUILD_TIME
ARG APP_VERSION=2.0.0

# Forces the gate into this image's graph — BuildKit prunes an unreferenced
# stage, and a pruned guard is a guard that never runs. It matters here for the
# same reason as the Node image: a rolling deploy where one service lagged is
# precisely the state `/version` diagnoses, and a peer that answers "unknown" is
# the peer you cannot rule out.
COPY --from=build-args /bin/true /tmp/.build-args-checked

ENV BUILD_SHA=$GIT_SHA \
    BUILD_TIME=$BUILD_TIME \
    APP_VERSION=$APP_VERSION \
    PYTHONUNBUFFERED=1 \
    # No .pyc files: the image is read-only in practice and writing them only
    # dirties the layer at runtime.
    PYTHONDONTWRITEBYTECODE=1

# `--prefix=/install` then copying into /usr/local is sound HERE and fragile
# in general: it works because the service starts with `python -m`, so no
# console script exists with a `#!/install/bin/python` shebang baked in. The
# day an entry point is added, that shebang points at a path absent from this
# image and the failure is `No such file or directory` at exec.
COPY --from=deps /install /usr/local
COPY services/rag-service/rag_service ./rag_service
# Beside the package, where `rerank_model.MODEL_DIR` reads it: `/app/.models`.
COPY --from=rerank-model /models ./.models
COPY --from=token-encoding /models ./.models

# Non-root, created here because the Python base image has no unprivileged user
# of its own — unlike `node`.
RUN useradd --system --create-home --uid 10001 rag
USER rag

# `python -m` rather than a script, so the process is PID 1 and receives
# SIGTERM directly — grpc.aio's graceful stop depends on seeing it.
CMD ["python", "-m", "rag_service.bootstrap"]
