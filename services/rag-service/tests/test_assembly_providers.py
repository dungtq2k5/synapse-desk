"""Which providers a configuration names, and which Ollama models the boot checks."""

from types import SimpleNamespace

from rag_service.assembly import configured_providers, ollama_models
from rag_service.settings import AiProviders, resolve_ai_settings


def test_each_role_reads_its_own_switch():
    config = SimpleNamespace(generation_provider="ollama", embedding_provider="gemini")

    assert configured_providers(config) == AiProviders(  # type: ignore[arg-type]
        generation="ollama", embedding="gemini"
    )


def _expected(providers: AiProviders) -> list[str]:
    fast = resolve_ai_settings("FAST", providers)
    quality = resolve_ai_settings("QUALITY", providers)
    models: set[str] = set()
    if providers.generation == "ollama":
        models |= {fast.generation_model, quality.generation_model, fast.cheap_model}
    if providers.embedding == "ollama":
        models.add(fast.embedding_model)
    return sorted(models)


def test_no_ollama_model_when_neither_role_uses_ollama():
    assert ollama_models(AiProviders(generation="gemini", embedding="gemini")) == []


def test_generation_on_ollama_checks_both_tiers_and_the_cheap_model_only():
    providers = AiProviders(generation="ollama", embedding="gemini")

    models = ollama_models(providers)

    assert models == _expected(providers)
    assert resolve_ai_settings("FAST", providers).embedding_model not in models
    assert resolve_ai_settings("FAST", providers).cheap_model in models
    assert len(models) >= 2


def test_embedding_on_ollama_checks_only_the_embedding_model():
    providers = AiProviders(generation="gemini", embedding="ollama")

    assert ollama_models(providers) == [
        resolve_ai_settings("FAST", providers).embedding_model
    ]


def test_both_on_ollama_checks_the_union_once_each_in_order():
    providers = AiProviders(generation="ollama", embedding="ollama")

    models = ollama_models(providers)

    assert models == _expected(providers)
    assert models == sorted(set(models))
