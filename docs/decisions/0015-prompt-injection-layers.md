# 0015 — Direct prompt injection: regex, a cheap LLM, and a nonce boundary

**Status:** accepted · **Code:** `services/rag-service/`

## Decision

Three layers. Layer A is a multilingual regex pass. Layer B is a model check. Layer C is a per-request **nonce** delimiting the source block in the prompt.

**Layer B, by surface and provider:**

| Surface | Gemini | Ollama |
| :--- | :--- | :--- |
| `Ask`, `Draft` | a decision model (`gemini-decision-1`): a yes/no answer with a probability, refused at a measured threshold; the cheap-tier LLM check answers when the decision call fails | the cheap-tier LLM check |
| `Chat` | the cheap-tier LLM check, fused into greeting Layer 2, with the conversation's history | the same |

## Why

- **The local ONNX classifier was measured and does not work here.** It was removed rather than left dormant — a disabled code path with a 1.4 GB conditional build stage is maintenance surface for a defence measurement says cannot serve this corpus.
- **The two obvious replacements fail the same way.** `llm-guard`'s `PromptInjection` scanner defaults to the same weights just rejected, with the same `en` tag and the same false refusals, behind a library that pulls in a large transformer stack.
- **A decision model replaces the LLM check only where it's measured to refuse no more real questions and miss no more injections.** `eval/injection_eval.py` measures any classifier over `eval/injection_set.yaml` (400 items in four languages), and `eval/followup_eval.py` measures how often a short reply to the assistant reads as a greeting. On `Ask` and `Draft`, `gemini-decision-1` matched the LLM check with no errors, at lower cost and latency. On `Chat`, no decision model held with history (real questions refused), and a bare message misread replies like "yes" as greetings, so `Chat` keeps the fused LLM check. On Ollama, no decision model stays loaded beside the generation and embedding models on the target GPU, so a check on every request swaps models and times out.
- **A threshold is measured per model,** never shared: a decision model's probability measures concentration, not calibrated correctness.
- **Layer A must be multilingual.** The one confirmed prompt defect ever found in this system was an English-only assumption in a system multilingual by design.

## Consequences

- **Delimiter forgery is deliberately not a refusal pattern.** Once the boundary is a nonce, a literal `SOURCES:` in a question is inert — and users legitimately paste document excerpts, error logs and prior email threads into a question. Log it as a near-miss and let it through.
- A refusal needs its own proto status; `GREETING` is actively wrong for it.
- A refusal says nothing about what triggered it.
- **Out of scope, decided rather than overlooked:** indirect injection (poisoned documents) and query-length caps. Query length is cost control, not a security control.
