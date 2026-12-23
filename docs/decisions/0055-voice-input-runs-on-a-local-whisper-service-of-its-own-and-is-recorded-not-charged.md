# 0055 — Voice input runs on a local Whisper service of its own, and is recorded, not charged

**Status:** accepted · **Code:** `services/speech-service/`, `packages/grpc-proto/src/proto/synapsedesk/speech/speech.proto`, `services/api-gateway/src/modules/transcriptions/`, `packages/contracts/src/configs/transcription.config.ts`, `services/ingestion-service/src/modules/ai-ledger/` (`recordTranscription`)

## Decision

**Speech to text is a separate Python service, `speech-service`, running `faster-whisper` on the CPU,** with no external provider and no switch to one. It serves one gRPC call, `Transcribe`: a recording of at most 61 seconds in, its text, detected language and length out. It holds one pinned model (`SPEECH_MODEL`, `small` in production, int8, `SPEECH_CPU_THREADS` 6), refuses to start without it, runs one transcription at a time with two waiting, and never stores the audio or logs the words.

**Clients send the recording once it is finished, over HTTP:** `POST /api/v1/transcriptions`, multipart, 1 MB at most. The text goes into the chat box unsent, for the person to edit.

**Use is recorded, not charged.** Each transcription writes an `ai_transcriptions` row (RDM Table 51) through ingestion-service after the answer, and the AI usage page shows the cycle's count and minutes. Nothing gates a request but a per-person rate limit of 6 a minute.

## Why

Measured on the development machine (12 threads, 15 GB RAM, an AMD GPU that `faster-whisper` can't use), with the local LLM loaded:

| Model | 60 s clip | Peak RAM | Vietnamese WER |
| :--- | :--- | :--- | :--- |
| `small` | 6.7 s (7.5 s while Ollama generates) | 845 MB | .059 |
| `large-v3-turbo` | 15.5–19 s | 2.05 GB | .059 |
| `tiny` / `base` | 1.3–3.1 s | under 400 MB | .324 / .235 |

`small` matched `large-v3-turbo`'s accuracy at less than half the time and RAM; `tiny` and `base` failed on Vietnamese. Ollama runs on the GPU, so the two barely slowed each other (Whisper +2–22%, Ollama about 5%), and no rule that turns the local LLM off was needed.

The alternatives that lost:

- **Gemini's audio input, or GCP Speech-to-Text.** Cheap, but an external provider for every recording, a second Google credential for GCP, and a provider switch to maintain; the decision was local only.
- **The browser's built-in speech recognition.** Missing in Firefox, sends Chrome's audio to Google outside our control, and behaves differently on the web and in the app.
- **Whisper inside rag-service.** A CPU-bound transcription of several seconds would compete with Ask's streamed answers in one process. A service of its own can be capped by its container (6 CPUs, 1.75 GiB) without touching rag-service.
- **The WebSocket.** Finished-recording upload is one request and one answer; the realtime gateway's 1 MB message cap, request ids and error codes would all be rebuilt by hand. Live partial transcripts would need it, and nobody asked for them.
- **Charging transcriptions to the AI budget.** The compute is ours, so any price would be invented, and a zero-cost `ai_generations` row would dilute that table's money rates.

## Consequences

- **A seventh gRPC service and a second Python image** (1.7 GB, mostly the model), with its own CI jobs, model cache and k8s manifest.
- **One instance answers six to ten 60-second recordings a minute.** On a quiet machine a 60-second recording of real speech takes 6 to 7 seconds in English and 7 to 10 in Vietnamese. A fourth concurrent call is a 503 `TRANSCRIPTION_BUSY` at once; scaling is more replicas, each holding its own model.
- **The queue is as deep as the gateway's 45-second deadline allows.** With two waiting, the last of three simultaneous 60-second recordings answers in about 30 seconds at worst. With four waiting, the fifth Vietnamese recording would take about 44 seconds on a quiet machine, so any load would make that person wait out the deadline only to be told it failed. On a machine whose every CPU is busy the third can still miss it, and Try again is the way out.
- **Whisper sometimes redoes a passage, and the limits allow for it.** It distrusts text that repeats itself and decodes it again at a higher temperature, which is its guard against looping and invented words, so it stays on. A retry takes longer and raises the peak from under 1 GB to about 1.35 GB, so the container has 1.75 GiB.
- **Languages are a closed list:** the 99 codes in the pinned models' vocabularies, held equal across speech-service, contracts and the model by two guards. A model that adds one (`large-v3` adds `yue`) needs the list widened first.
- **A failed record is an undercount, never a lost answer.** It is logged and alerted (`TranscriptionLedgerFailures`); a retry after a success the client never saw counts twice. Both are accepted for a record that charges nothing.
- **Silence is an error, not text.** The voice-activity filter is on, because without it Whisper invents words ("Thank you.") for silence; an empty transcript is a 422 `NO_SPEECH`.
