# The demo on the PC

`https://synapsedeskapp.com`, served from this PC through the Cloudflare Tunnel. Every process runs in the `synapsedesk-demo` Compose project (`compose.yaml`). It publishes no host ports and keeps its own volumes, so development, `db:reset` and the test suites never touch it.

All commands run from the demo worktree's `deploy/demo/`, unless they say otherwise.

## Once

1. **A worktree, outside the Syncthing folder.** The images are built from it, so a dirty development tree never reaches them:

   ```sh
   git -C ~/Documents/code/synapse-desk worktree add --detach ~/synapsedesk-demo main
   cd ~/synapsedesk-demo && npm ci && npm run build   # for the tools service
   mkdir -p .demo-seed   # where the read-only mount takes the seed's manifest
   cd deploy/demo
   ```

2. **Settings.** Copy each example and fill in the secrets:

   ```sh
   cp .env.example .env
   for f in env/*.env.example; do cp "$f" "${f%.example}"; done
   ```

   - **`.env`:**
     - `DEMO_SOURCE`: this worktree's root.
     - `DB_PASSWORD`: the same password in every `DATABASE_URL` under `env/`.
   - **`env/*.env`:** the secrets each service's example marks.
   - **`env/tools.env`:** `SEED_DEMO_PASSWORD`.

3. **Keys.** In `secrets/` (gitignored, mounted read-only at `/run/secrets/synapsedesk`): `serviceAccountKey.json` (the real Firebase project) and the demo's own JWT key pairs, generated in the worktree:

   ```sh
   (cd ~/synapsedesk-demo && npm run keys:generate)
   mkdir -p secrets && cp ~/synapsedesk-demo/services/auth-service/secrets/jwt-*.key \
     ~/synapsedesk-demo/services/api-gateway/secrets/jwt-*.pub secrets/
   chmod 600 secrets/*.key secrets/serviceAccountKey.json
   chmod 644 secrets/*.pub   # the gateway runs as its own user; these are public
   ```

   The Node services run as uid 1000, which owns the private files if you do.

   The web's `FIREBASE_API_KEY` is the real project's Web API key, from the Firebase console (the project's web app config).

4. **The tunnel.**

   ```sh
   mkdir cloudflared
   cp cloudflared.example.yaml cloudflared/config.yaml   # put the tunnel id in it
   cp ~/.cloudflared/<tunnel-id>.json cloudflared/
   cloudflared tunnel route dns synapsedesk-local synapsedeskapp.com
   ```

   **One connector per tunnel:** while the demo is up, don't run `cloudflared tunnel run` on the host. Development that needs a public address uses a tunnel of its own.

5. **Outside the PC:**
   - Cloudflare: HSTS on for the zone, and `www` redirected to the root.
   - Firebase Auth: `synapsedeskapp.com` under authorized domains.
   - The storage bucket's CORS: the origin allowed.
   - Stripe, test mode: a webhook endpoint at `https://synapsedeskapp.com/api/v1/webhooks/stripe`, its secret in `env/auth-service.env`.

## Build and start

```sh
git -C ~/synapsedesk-demo checkout --detach <commit>
export DEMO_SHA=$(git -C ~/synapsedesk-demo rev-parse --short HEAD)
export DEMO_BUILD_TIME=$(date -u +%FT%TZ)
docker compose build
docker compose up -d       # the migrate services run first, then the rest
docker compose ps          # everything healthy; the migrate ones "exited (0)"
```

## First data

The demo starts empty: the plan catalog, plus the Super Admin that auth-service creates from `SUPER_ADMIN_*`.

```sh
# From the host, against Stripe's test mode: the products and prices.
node ~/synapsedesk-demo/scripts/provision-stripe.mjs
# On the demo's network:
docker compose --profile tools run --rm tools npm run plans:seed:apply
```

Optionally, sample organizations. Documents are skipped; they come in through the app.

```sh
docker compose --profile tools run --rm tools npm run seed:demo        # what it would write
docker compose --profile tools run --rm tools npm run seed:demo:apply
```

The Super Admin enrolls in two-step at first sign-in.

## Every day

```sh
docker compose ps
docker compose logs -f api-gateway          # any service by its name
docker compose restart web
docker compose down                         # stop; the volumes stay
```

Logs rotate at 5 × 20 MB per service.

## Update to a new commit

The demo runs `main`. After a pull request merges, rebuild and start as above with `main`'s new commit. `up -d` replaces what changed, and the migrate services run before their services start again.

**If the new commit adds a service or a required setting, add it to `env/` first:** Compose stops at a missing env file, and a service stops at a missing key. Compare each `env/*.env` with its example.

### Once, on a demo from before voice input: speech-service

Voice input adds a service and one gateway setting. In `deploy/demo`, before the first `up -d` with it:

```sh
cp env/speech-service.env.example env/speech-service.env
echo 'SPEECH_SERVICE_URL = speech-service:50256' >> env/api-gateway.env
```

The new file has no secrets to fill in, and the gateway doesn't start without the new setting. The image is about 1.7 GB, mostly the Whisper model, and it runs with up to 6 CPUs and 1.75 GB of memory. The gateway doesn't wait for it: while it's down, only dictation fails.

### Once, on a demo with AI history: the chunk-usage cursor

The nightly chunk-usage projection reads from a cursor and refuses to run without one. A fresh database gets the cursor from its schema step, but a demo database that already held AI generations does not, and its log then shows `chunk-usage-projection FAILED … No 'chunk-usage-projection' row in projection_cursors` every night. Write the cursor once, with Postgres running and outside the 02:00 nightly run:

```sh
docker compose run --rm --no-deps ingestion-service node dist/src/projection-backfill.js
```

It exits 0 with "Backfill applied N chunk counter update(s)". Running it again is safe: with the cursor present it only projects what is outstanding.

## Local models (Ollama)

The demo runs on Gemini. Each role can move to local models instead: `AI_GENERATION_PROVIDER` in `env/rag-service.env`, and `AI_EMBEDDING_PROVIDER` in `env/rag-service.env` **and** `env/ingestion-service.env` (always the same value), each `gemini` or `ollama`.

```sh
docker compose up -d ollama          # naming it activates the local-ai profile
docker compose --profile local-ai exec ollama ollama pull qwen2.5:3b-instruct-q4_K_M
docker compose --profile local-ai exec ollama ollama pull qwen2.5:7b-instruct-q4_K_M
docker compose --profile local-ai exec ollama ollama pull nomic-embed-text:v1.5
```

The models land in the PC's own `~/.ollama/models`, the store development's `ollama` uses too, so nothing downloads twice. **Run one Ollama at a time:** development's container (or a host service) beside the demo's splits the GPU.

**Generation:** set `AI_GENERATION_PROVIDER = ollama`, then `docker compose up -d --force-recreate rag-service`.

**Embedding** is a rebuild: each model has its own Qdrant collection, built from the chunk text in Postgres. Run the script as a one-off ingestion container, with ingestion's own env, so its guard reads the real switch. From Gemini to Ollama:

```sh
# 1. Pre-fill, everything running (the long part):
docker compose run --rm --no-deps ingestion-service node dist/src/ai-reembed.js --model ollama
# 2. Stop both, letting a job in flight finish:
docker compose stop -t 120 rag-service ingestion-service
docker compose ps -a rag-service ingestion-service   # both must show "Exited"
# 3. Catch up (seconds):
docker compose run --rm --no-deps ingestion-service node dist/src/ai-reembed.js --model ollama
# 4. Set AI_EMBEDDING_PROVIDER = ollama in both env files, then:
docker compose up -d rag-service ingestion-service
```

- **Why stop both:** with ingestion stopped, nothing changes in Postgres, so the new collection is complete when they start. rag-service writes its AI usage records through ingestion, so it stops too. Meanwhile the site answers 503 for AI and document pages; tickets and sign-in keep working.
- **Never run it against the active model while the services run.** The script refuses `--model` for the provider its env names as active (`--services-stopped` overrides that, for a repair with both stopped). That refusal is also a safe check that the command works: `... ai-reembed.js --model gemini` on a Gemini demo should refuse and touch nothing.
- **Switching back** is the same four steps with `--model gemini`. `--drop <gemini|ollama>` deletes a model's collection once it's unused.
- **Until a model's collection is complete,** retrieval answers 503 with `Retry-After: 60` rather than search a wrong one.

## Back up

The four Postgres volumes and Qdrant's (one collection per embedding model; any of them can be rebuilt from Postgres with `ai-reembed.js`). Redis and NATS rebuild themselves.

```sh
docker compose exec postgres-auth pg_dump -U postgres synapsedesk_auth > auth-$(date +%F).sql
docker run --rm -v synapsedesk-demo_qdrant_data:/q -v "$PWD":/out alpine tar czf /out/qdrant-$(date +%F).tgz -C /q .
```

## The offline page

A Cloudflare Worker (`offline-worker/`) passes every request to the site unchanged. When the PC or a container isn't answering, a visitor's page load gets the demo's own "offline right now" page instead of Cloudflare's error. The API, GraphQL, the socket, any `POST` and inbound mail keep their real errors. It runs on Cloudflare, so it works with the PC off.

```sh
cd offline-worker
npx wrangler@4 login
npx wrangler@4 deploy          # routes: synapsedeskapp.com/* and www
npx wrangler@4 delete          # to remove it
```

To see it work: `docker compose stop cloudflared`, open the site, and the page shows; `docker compose start cloudflared` brings the site back.

## The same file in CI

CI's `stack` job (`npm run images:stack`, `ci-stack.sh`) builds and starts this file with `compose.ci.yaml` layered on top: the Firebase emulator instead of a Google project, placeholder Stripe, Resend and Gemini keys, and no cloudflared. It runs as its own project (`synapsedesk-ci`) with `ci-<sha>` image tags and writes its env files to a temporary directory, so running it on this PC never touches the demo's containers, volumes, images or `env/*.env`.

## When the site doesn't answer

1. **`docker compose ps`:** which one isn't healthy. Its `logs` say why.
2. **`docker compose logs cloudflared`:** "Registered tunnel connection" means the tunnel is up. If it isn't, Cloudflare answers with error 1033.
3. **A migrate service that exited non-zero** keeps its service from starting. Its log names the database problem.
4. **A full `test:e2e:web` run takes the whole machine** for about 50 minutes, so the demo answers slowly meanwhile.
5. **Mail:** Resend's free quota is 100 a day, and it's the demo's alone, since the tests use a fake.
