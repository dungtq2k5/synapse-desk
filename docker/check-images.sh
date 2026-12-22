#!/usr/bin/env bash
# The image checks that NEED a daemon, as something that runs.
#
# The static half — phantom imports, version-pin agreement, floating tags —
# lives in `packages/repo-guards/src/image-contract.spec.ts` and runs on every
# `npm run test`, precisely because this script's predecessor is the measured
# argument against scripts: `check-ocr-image.sh` was correct and unrun for
# three weeks while the build it depended on was broken, its leftover images
# reading like current state. What stays here is only what a file parse cannot
# decide: that the images build, that the runtime trees resolve, that the
# stage guards actually fire.
#
#     ./docker/check-images.sh            # everything: ~all eight builds
#     ./docker/check-images.sh --ocr-only # just the OCR section
#
# Minutes, not seconds. CI runs it on every push (`npm run images:check`, the
# `images` job); run it locally when the Dockerfiles change.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

NODE_SERVICES=(api-gateway auth-service ticket-service ingestion-service notification-service storage-service)
GIT_SHA="$(git rev-parse HEAD)"
BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

PLAIN=synapsedesk/ocr-check:default
OCR=synapsedesk/ocr-check:runtime-ocr

# A failing run must clean up too: `docker rmi` at the tail only ran on
# success, which is why 2026-08-13's wreckage sat on this machine for three
# weeks reading like current state. Only the throwaway ocr-check pair is
# removed — the service images are the artifacts this script exists to
# produce.
trap 'docker rmi "$PLAIN" "$OCR" >/dev/null 2>&1 || true' EXIT

fail() { echo "  FAIL: $1" >&2; exit 1; }

# `IMAGE_CACHE=gha` (CI sets it): each image reads and writes its own scope in
# the GitHub Actions cache. One scope per image, because a `mode=max` write
# replaces its scope's whole manifest, so a shared scope would keep only the
# last image built. Unset, a plain local build.
cache_args() { # tag
  [[ "${IMAGE_CACHE:-}" == gha ]] || return 0
  local scope="${1//[^a-zA-Z0-9-]/-}"
  echo "--load --cache-from type=gha,scope=$scope --cache-to type=gha,mode=max,scope=$scope"
}

build_node() { # tag, service, [target]
  # shellcheck disable=SC2046 # cache_args prints separate flags on purpose
  docker build -f docker/node-service.Dockerfile $(cache_args "$1") \
    ${3:+--target "$3"} \
    --build-arg SERVICE="$2" \
    --build-arg GIT_SHA="$GIT_SHA" \
    --build-arg BUILD_TIME="$BUILD_TIME" \
    -t "$1" . >/dev/null
}

# ---------------------------------------------------------------- OCR section

# Unchanged in substance from `check-ocr-image.sh`, which now delegates here.
ocr_checks() {
  echo "Building both OCR-comparison targets…"
  # **No `--target` on the first one, deliberately.** That is how every other
  # service is built, and the check is only meaningful if it exercises the
  # same command. The first version of the stage put `runtime-ocr` last in
  # the file, which made it the default — both images came out identical,
  # with tesseract in each, and the entire point of a second target was
  # silently lost.
  build_node "$PLAIN" ingestion-service
  build_node "$OCR" ingestion-service runtime-ocr

  echo "ocr-1. the cost boundary — the default target carries no OCR"
  for binary in tesseract pdftoppm; do
    if docker run --rm --entrypoint sh "$PLAIN" -c "command -v $binary" >/dev/null 2>&1; then
      fail "$binary is in the DEFAULT image; every service would carry it"
    fi
    docker run --rm --entrypoint sh "$OCR" -c "command -v $binary" >/dev/null 2>&1 \
      || fail "$binary is missing from runtime-ocr"
  done
  echo "   ok — absent from the default image, present in runtime-ocr"

  echo "ocr-2. the USER round trip — installed as root, runs as node"
  who=$(docker run --rm --entrypoint sh "$OCR" -c 'id -un')
  [[ "$who" = "node" ]] || fail "runtime-ocr runs as '$who', not node"

  # Executable BY that user, which is the half a `command -v` as root misses.
  docker run --rm --entrypoint sh "$OCR" -c 'tesseract --version >/dev/null 2>&1' \
    || fail "tesseract is not executable by node"
  docker run --rm --entrypoint sh "$OCR" -c 'pdftoppm -v >/dev/null 2>&1' \
    || fail "pdftoppm is not executable by node"
  echo "   ok — runs as node, and both binaries execute as that user"

  echo "ocr-3. every language the API accepts has data in the image"
  # **Derived from `TESSERACT_CODE_BY_LANGUAGE`, not restated here.** This
  # check used to assert `eng` alone, which is how the image came to ship one
  # language while the DTO accepted eight: the check encoded the same
  # assumption as the Dockerfile, so it agreed with the bug.
  LANGS=$(
    sed -n '/^export const TESSERACT_CODE_BY_LANGUAGE/,/^};/p' \
      packages/contracts/src/configs/document.config.ts |
      grep -oE ":[[:space:]]*'[a-z_]+'" |
      grep -oE "[a-z_]+'" | tr -d "'"
  )
  [[ -n "$LANGS" ]] || fail "could not read TESSERACT_CODE_BY_LANGUAGE — has the mapping moved?"

  INSTALLED=$(docker run --rm --entrypoint sh "$OCR" -c 'tesseract --list-langs 2>&1')
  for code in $LANGS; do
    echo "$INSTALLED" | grep -qx "$code" \
      || fail "tesseract has no '$code' data — a document declaring that language fails with 'Error opening data file'"
  done
  echo "   ok — $(echo "$LANGS" | tr '\n' ' ')"
}

if [[ "${1:-}" = "--ocr-only" ]]; then
  ocr_checks
  echo
  echo "OCR checks passed."
  exit 0
fi

# ---------------------------------------------------------------- 1. every image builds

# ingestion-service builds its REAL target (`runtime-ocr`); the others build
# the default. rag and speech have their own files.
echo "1. every service image builds"
for service in "${NODE_SERVICES[@]}"; do
  target=""
  [[ "$service" = "ingestion-service" ]] && target="runtime-ocr"
  echo "   building $service${target:+ ($target)}…"
  build_node "synapsedesk/$service" "$service" "$target" \
    || fail "$service did not build"
done
echo "   building rag-service…"
# shellcheck disable=SC2046
docker build -f docker/rag-service.Dockerfile $(cache_args synapsedesk/rag-service) \
  --build-arg GIT_SHA="$GIT_SHA" \
  --build-arg BUILD_TIME="$BUILD_TIME" \
  -t synapsedesk/rag-service . >/dev/null || fail "rag-service did not build"
echo "   building speech-service…"
# shellcheck disable=SC2046
docker build -f docker/speech-service.Dockerfile $(cache_args synapsedesk/speech-service) \
  --build-arg GIT_SHA="$GIT_SHA" \
  --build-arg BUILD_TIME="$BUILD_TIME" \
  -t synapsedesk/speech-service . >/dev/null || fail "speech-service did not build"
echo "   ok — all eight built"

# --------------------------------------------------------------- 3. the runtime tree actually resolves
#
# The centrepiece, and building alone would not find what it finds: a
# type-only phantom fails the build, but a VALUE phantom in a service compiled
# by SWC ships and dies at `docker run` — measured, `import 'dotenv/config'`
# on line 2 of storage-service's `main.js` would have been the first line the
# container ever failed on.
#
# The composition with the static spec is what makes this complete:
# `image-contract.spec.ts` proves src-imports ⊆ declared; this proves
# declared ⊆ installed-and-resolvable *from the service directory of the
# pruned runtime image*. Together: everything imported resolves.
# `import.meta.resolve`, not `require.resolve` — ESM-only packages
# (pdfjs-dist) have no require export and would false-fail.
# `ERR_PACKAGE_PATH_NOT_EXPORTED` counts as resolved: Node raises it only after
# finding the installed package, whose `exports` name subpaths and no `.`
# (read-excel-file, imported as `read-excel-file/node`).
echo "3. every declared dependency resolves inside the runtime image"
for service in "${NODE_SERVICES[@]}"; do
  docker run --rm -w "/app/services/$service" --entrypoint node \
    "synapsedesk/$service" \
    --input-type=module -e '
      import { readFileSync } from "node:fs";
      const own = JSON.parse(readFileSync("package.json", "utf8"));
      const libs = ["contracts", "core", "nest-common", "grpc-proto"].map((lib) => `packages/${lib}`).map((lib) =>
        JSON.parse(readFileSync(`/app/${lib}/package.json`, "utf8")));
      const deps = new Set([own, ...libs].flatMap((m) => Object.keys(m.dependencies ?? {})));
      let failed = 0;
      for (const dep of deps) {
        try { import.meta.resolve(dep); }
        catch (error) {
          if (error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED") continue;
          console.error(`  cannot resolve ${dep}`); failed = 1;
        }
      }
      process.exit(failed);
    ' || fail "$service: a declared dependency does not resolve in the runtime image"
  echo "   ok — $service"
done

# --------------------------------------------------------------- 6. the heap bound and the stage guard both hold

echo "6. runtime-ocr carries the heap bound; runtime does not; the guard fires"
env_of() { docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$1"; }

env_of synapsedesk/ingestion-service | grep -q '^NODE_OPTIONS=.*max-old-space' \
  || fail "runtime-ocr (ingestion) is missing the NODE_OPTIONS heap bound"
if env_of synapsedesk/auth-service | grep -q '^NODE_OPTIONS='; then
  fail "plain runtime carries NODE_OPTIONS — an ingestion-shaped cap on a service that parses nothing"
fi

# The NEGATIVE build: runtime-ocr must refuse any other SERVICE. Cached
# layers make this fail in seconds, in the ocr-args stage.
if docker build -f docker/node-service.Dockerfile --target runtime-ocr \
    --build-arg SERVICE=api-gateway \
    --build-arg GIT_SHA="$GIT_SHA" \
    --build-arg BUILD_TIME="$BUILD_TIME" \
    -t synapsedesk/ocr-guard-probe . >/dev/null 2>&1; then
  docker rmi synapsedesk/ocr-guard-probe >/dev/null 2>&1 || true
  fail "runtime-ocr accepted SERVICE=api-gateway — the ocr-args guard is not wired"
fi
echo "   ok — bound present, absent, and guard refused a gateway build"

# --------------------------------------------------------------- 7. the build-args gate held

# `SERVICE_NAME`/`BUILD_SHA`/`BUILD_TIME` non-empty in every image. This is
# what tethers the `COPY --from=build-args /bin/true` line: that copy is
# load-bearing and looks like debris, and a guard whose only tether is one
# puzzling COPY is a guard one tidy-up away from silence.
echo "7. every image identifies itself"
for service in "${NODE_SERVICES[@]}"; do
  for var in SERVICE_NAME BUILD_SHA BUILD_TIME; do
    env_of "synapsedesk/$service" | grep -q "^$var=.." \
      || fail "$service: $var is empty or missing"
  done
done
for python_service in rag-service speech-service; do
  for var in BUILD_SHA BUILD_TIME; do
    env_of "synapsedesk/$python_service" | grep -q "^$var=.." \
      || fail "$python_service: $var is empty or missing"
  done
done
echo "   ok — all eight"

# --------------------------------------------------- 7a. the migrate target
#
# The init container ADR 0043 chose. Three properties, none of which a file
# parse can decide:
#
#   - it BUILDS for a service that owns a schema;
#   - it REFUSES one that does not, which is what keeps the manifest's
#     "init container exactly where a schema is" true on the image side too;
#   - it carries the Prisma CLI, which `runtime` cannot — that is the whole
#     reason the stage is `FROM build`.
echo "7a. the migrate target builds where a schema is and refuses where it is not"

# Every service that owns a schema, as CD builds them.
for service in auth-service ticket-service ingestion-service notification-service; do
  echo "   building $service (migrate)…"
  build_node "synapsedesk/$service-migrate" "$service" migrate \
    || fail "migrate target failed to build for $service"
  docker run --rm --entrypoint sh "synapsedesk/$service-migrate" \
    -c 'test -f prisma/schema.prisma && npx prisma --version >/dev/null' \
    || fail "$service's migrate image lacks the schema or the Prisma CLI"
done

# api-gateway owns no schema. The stage must refuse it rather than produce an
# image whose init container would hang the pod at Init:Error forever.
if docker build -f docker/node-service.Dockerfile --target migrate \
     --build-arg SERVICE=api-gateway \
     --build-arg GIT_SHA="$GIT_SHA" --build-arg BUILD_TIME="$BUILD_TIME" \
     -t synapsedesk/gateway-migrate-should-not-exist . >/dev/null 2>&1; then
  fail "migrate target built for api-gateway, which owns no prisma/schema.prisma"
fi
echo "   ok — built for all four, refused api-gateway"

# --------------------------------------------------------------- 8. OCR section

ocr_checks

# --------------------------------------------------------------- 9. web section
#
# Its own Dockerfile. Booted with no gateway behind it: the sign-in page
# renders without one, so what this proves is the image (the standalone
# server, its static files, the per-request policy), not the system.
web_checks() {
  echo "9. the web image builds, runs as node, and serves a nonced page"
  docker build -f docker/web.Dockerfile \
    --build-arg GIT_SHA="$GIT_SHA" \
    --build-arg BUILD_TIME="$BUILD_TIME" \
    -t synapsedesk/web . >/dev/null || fail "web did not build"

  [[ "$(docker image inspect synapsedesk/web --format '{{.Config.User}}')" = node ]] \
    || fail "web does not run as the node user"
  for var in SERVICE_NAME BUILD_SHA BUILD_TIME; do
    env_of synapsedesk/web | grep -q "^$var=.." \
      || fail "web: $var is empty or missing"
  done

  # An ephemeral host port, so a dev server on 5173 can't collide with it.
  web=$(docker run -d --rm -p 127.0.0.1::5173 -e GATEWAY_URL=http://localhost:9 synapsedesk/web)
  stop_web() { docker stop "$web" >/dev/null 2>&1 || true; }
  web_port=$(docker port "$web" 5173/tcp | head -1 | sed 's/.*://')
  for _ in $(seq 1 30); do
    curl -sf -o /dev/null "http://127.0.0.1:$web_port/login" && break
    sleep 1
  done
  page=$(curl -s -D - "http://127.0.0.1:$web_port/login") \
    || { stop_web; fail "web did not answer /login"; }
  nonce=$(printf '%s' "$page" | sed -n "s/.*'nonce-\([^']*\)'.*/\1/p" | head -1)
  [[ -n "$nonce" ]] || { stop_web; fail "web's /login carries no CSP nonce"; }
  printf '%s' "$page" | grep -qi '^x-content-type-options: nosniff' \
    || { stop_web; fail "web's /login lacks X-Content-Type-Options"; }
  printf '%s' "$page" | grep -q "nonce=\"$nonce\"" \
    || { stop_web; fail "web's scripts don't carry the request's nonce"; }
  chunk=$(printf '%s' "$page" | grep -o '/_next/static/[^"]*\.js' | head -1)
  curl -sf -o /dev/null "http://127.0.0.1:$web_port$chunk" \
    || { stop_web; fail "web does not serve its static chunks ($chunk)"; }
  stop_web
  echo "   ok — non-root, identified, /login nonced, static served"
}

web_checks

# --------------------------------------------------------------- 10. speech section
#
# What a build cannot show: the pinned model is in the image and readable by
# its non-root user, and a browser recording decodes with no ffmpeg installed.
# The fixture goes in on stdin; the image ships no tests.
speech_checks() {
  echo "10. speech-service transcribes inside its image, as its own user, with no ffmpeg"
  [[ "$(docker image inspect synapsedesk/speech-service --format '{{.Config.User}}')" = speech ]] \
    || fail "speech-service does not run as the speech user"
  out=$(docker run --rm -i --entrypoint python synapsedesk/speech-service -c '
import shutil, sys
from speech_service.config import load_config
from speech_service.transcriber import Transcriber, load_model
assert shutil.which("ffmpeg") is None, "ffmpeg is installed"
config = load_config()
transcript = Transcriber(load_model(config.model, 2)).transcribe(sys.stdin.buffer.read())
print(config.model, transcript.language, transcript.duration_ms)
' < services/speech-service/tests/fixtures/en15.webm) \
    || fail "speech-service did not transcribe its fixture inside the image"
  [[ "$out" =~ ^small\ en\ 150[0-9][0-9]$ ]] \
    || fail "speech-service answered '$out', not 'small en 15xxx'"
  echo "   ok — $out"
}

speech_checks

printf '\nsizes:\n'
docker images 'synapsedesk/*' --format '  {{.Repository}}:{{.Tag}}: {{.Size}}' | grep -v ocr-check

echo
echo "All checks passed."
