# SynapseDesk mobile app

The Android app for the end user: ask a question, follow requests, read the knowledge base, get push notifications, manage the account. It is an Expo development build (React Native, Hermes, the new architecture) that talks to the same gateway as the web.

There is no iOS build and no store release yet. Everything below is for running it on an emulator or a phone from this repository.

## What you need

| Tool | Version | Notes |
| :--- | :--- | :--- |
| Node | 24 (`.nvmrc`) | npm 11, from `packageManager` |
| JDK | 21 | Gradle uses `JAVA_HOME`; a newer `java` on the `PATH` is not used |
| Android SDK | platform `android-37.0`, build-tools 37.0.0, NDK 27.1.12297006 | under `ANDROID_HOME`; compileSdk 37, targetSdk 36, minSdk 24 |
| Emulator | an API 36 `google_apis_playstore` x86_64 image | the flows were written on a Pixel 8 AVD with 3 GB RAM |
| Maestro | 2.11 | only for the flows |
| Docker | | the dev stack's data services |

Google sign-in and push need a **Play Store image with a Google account signed in** on the device.

## Configuration

The app has no `.env`. It reads two environment variables and one file, when Metro starts or a build runs (`app.config.ts`):

| Input | Default | What it is |
| :--- | :--- | :--- |
| `GATEWAY_URL` | `http://localhost:3000` | The gateway's origin. A bare http(s) origin with no path, or the start fails. |
| `WEB_URL` | `http://localhost:5173` | The web's origin, opened in the browser for "Forgot password?" and "Sign up". Same rule. |
| `apps/mobile/google-services.json` | none | The Firebase config of the Android app `com.synapsedesk.mobile`. |

**`google-services.json` is private and gitignored.** Each developer downloads it from the Firebase console. It holds the project's API key and feeds both Google sign-in and FCM push. A start or build fails, naming the file, when it is missing or lacks the project id, this package's API key, or a web OAuth client (`client_type` 3).

**Google sign-in also needs the debug keystore's SHA-1** (`android/app/debug.keystore`, created by prebuild) registered on that Android app in Firebase. Download `google-services.json` again after adding it.

`src/theme/` is generated from `@synapsedesk/design-tokens` by `npm run tokens` and gitignored. `npm start` and `npm run android` run it first; run it yourself before a typecheck on a fresh checkout.

## Build and run

From the repository root, with the SDK and JDK in place:

```sh
# 1. Generate android/ (gitignored). Again after any plugin or native-config change.
cd apps/mobile && npx expo prebuild --clean -p android

# 2. Build the debug APK.
cd android && ./gradlew assembleDebug
# -> android/app/build/outputs/apk/debug/app-debug.apk

# 3. Install it on the one device adb sees.
adb install -r apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk

# 4. Start Metro (from the root). Add `-- --clear` after a dependency or config change.
npm start -w @synapsedesk/mobile
```

`npm run android -w @synapsedesk/mobile` does steps 2 and 3 through Expo instead.

Then forward the ports and open the app; it loads its bundle from Metro.

| Forward | For |
| :--- | :--- |
| `adb reverse tcp:8081 tcp:8081` | Metro |
| `adb reverse tcp:3000 tcp:3000` | the gateway |
| `adb reverse tcp:9199 tcp:9199` | the Storage emulator: presigned upload URLs point at `localhost:9199`, so uploads fail without it |
| `adb reverse tcp:5173 tcp:5173` | only the "Forgot password?" and "Sign up" links |

**On a real phone:** pair with `adb pair` / `adb connect` (or USB), install the same APK, and forward 8081. For the gateway, either forward 3000 too or start Metro with a `GATEWAY_URL` the phone can reach: `GATEWAY_URL=https://… npm start -w @synapsedesk/mobile`.

## What must be running

- **Data services, in Docker:** the four Postgres databases, Redis, NATS, Qdrant and the Firebase emulator (Storage on 9199).
- **Node services:** api-gateway (3000), auth, ticket, notification, storage and ingestion.
- **rag-service,** for AI answers.
- **speech-service (50256),** for dictation. `npm run setup:py` fetches its environment and models, and `SPEECH_MODEL=tiny` is enough for the flows and uses the least memory.
- **The web (5173),** only for the two links above.
- **The demo seed,** for the flows: they sign in as its requester, read from `.demo-seed/manifest.json`.

**Rebuild and restart a service after pulling a change to it.** A service started from an older build keeps the old behavior, and the app then fails in ways that look like app bugs (an upload skipped, a photo refused).

## Tests

```sh
npm run test:mobile        # the unit half: Jest, in-band
npm run test:e2e:mobile    # the Maestro flows, on the one emulator adb sees
```

**The unit half** pins `TZ=Asia/Ho_Chi_Minh` in its Jest config, so rows about local time hold on a UTC machine. The root `npm test` runs it between the web half and the rest.

**The flows start nothing:** the stack, Metro and the installed app come first. The runner (`test/e2e-mobile/run.ts`) puts the attachment files in the device's Downloads, forwards 3000 and 9199, signs the requester out everywhere (so a run doesn't depend on how many sessions the dev data holds), starts the hook that replies as an agent and speaks into the microphone, then runs two flows:

- **`sign-in`:** sign in, visit each tab, sign out.
- **`ask-and-reply`:** ask, with part of the question dictated, get a live reply, then the subflows for attachments, a dictated reply, notifications, knowledge, profile and security. Security is last because it signs out everywhere.

One flow alone: `maestro test -e EMAIL=… -e 'PASSWORD=…' apps/mobile/maestro/sign-in.yaml`. `ask-and-reply` needs the runner's hook, so it only runs through the runner.

**Dictation needs an emulator started with `-grpc 8554`.** The runner plays a recorded sentence into the emulator's microphone through that port, so `ask-and-reply` can't run on a phone. It reads the emulator's own `emulator_controller.proto` from the Android SDK, and the port from the file the emulator writes under `$XDG_RUNTIME_DIR/avd/running`, which a desktop session sets.

## Low-memory machines

The generated `android/gradle.properties` asks for more memory than a 16 GB machine has spare beside the stack and an emulator. A user-level `~/.gradle/gradle.properties` wins over it:

```properties
org.gradle.jvmargs=-Xmx2g -XX:MaxMetaspaceSize=1g
org.gradle.workers.max=2
org.gradle.parallel=false
kotlin.daemon.jvmargs=-Xmx1g
```

`./gradlew --stop` frees the daemon's memory between builds.

## Things that cost time

- **The sign-in limit.** Dev allows 5 sign-ins per 15 minutes per address and account. A run signs the requester in twice on the phone and once from the runner, which the gateway counts apart (they arrive from different addresses), so the third run inside 15 minutes is refused on the phone. Clear it in the dev Redis: `docker exec synapsedesk-redis sh -c 'redis-cli --scan --pattern "*authTier*" | xargs -r redis-cli del'`.
- **The dictation limit.** Each person has 6 transcriptions a minute, and a run uses two.
- **Old unread notifications.** The notifications subflow fails when the demo requester has more than 20 unread, since "Mark all as read" marks only what is loaded. Clear them in the app, under Alerts, with "Unread only" on.
- **Machine load.** Flows and builds flake under load; gateway calls time out. Wait for the load average to fall below about 4 before a run.
- **Shared packages.** The app typechecks against the built `dist` of the shared packages. After changing one, build it before `tsc -p apps/mobile`.
- **Knowledge search in dev.** The seeded documents have no vectors, so search finds nothing until a document is uploaded and indexed.
- **Phone verification in dev** sends a real SMS through the configured provider. Don't enter a number that isn't yours.
- **Jest that won't exit.** React Query's garbage-collection timer keeps the process open; specs use `gcTime: Infinity` and clear the client in `afterEach`.
- **Writing flows:**
  - The keyboard's autocorrect swaps some words for emoji ("receipt", "chair"); type plainer words.
  - Maestro's `hideKeyboard` sends Back, which leaves the app when no keyboard is up.
  - A target below the fold or under the keyboard is missed; wait for or scroll to an element first.
  - Screenshots with absolute paths fail.
- **`adb shell input text`:** `%s` means a space and `!` needs escaping.
