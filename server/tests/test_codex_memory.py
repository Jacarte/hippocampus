"""Exercise the real pinned SDK's validation, factory and Memory constructor."""
from pathlib import Path
import sys
from unittest.mock import Mock

import pytest
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from services import codex_memory as compat
from services.codex_llm import CodexLLM, DEFAULT_MODEL
from services.runtime import get_config_from_env, validate_memory_config


def test_codex_real_sdk_initialization_without_login(tmp_path, monkeypatch):
    import mem0
    import mem0.memory.main as main
    from mem0.configs.base import MemoryConfig
    assert mem0.__version__ == "2.0.7"
    monkeypatch.setenv("MEM0_LLM_PROVIDER", "openai-codex")
    monkeypatch.delenv("MEM0_LLM_MODEL", raising=False)
    monkeypatch.delenv("MEM0_LLM_EXTRA_CONFIG", raising=False)
    monkeypatch.setenv("MEM0_HISTORY_DB_PATH", str(tmp_path / "history.db"))
    monkeypatch.setenv("OPENAI_BASE_URL", "https://unused.invalid")
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    config = get_config_from_env()
    validate_memory_config(config)
    with pytest.raises(ValidationError, match="Unsupported LLM provider"):
        MemoryConfig(**config)
    monkeypatch.setattr(main.EmbedderFactory, "create", Mock(return_value=Mock()))
    monkeypatch.setattr(main.VectorStoreFactory, "create", Mock(return_value=Mock()))
    monkeypatch.setattr(main, "MEM0_TELEMETRY", False)
    monkeypatch.setattr(main, "capture_event", Mock())
    memory = compat.memory_from_config(config)
    assert isinstance(memory, mem0.Memory)
    assert isinstance(memory.config, compat.CodexMemoryConfig)
    assert isinstance(memory.config.llm, compat.CodexLlmConfig)
    assert memory.config.llm.provider == "openai-codex"
    assert isinstance(memory.llm, CodexLLM)
    assert memory.llm.config.model == DEFAULT_MODEL
    assert memory.llm.config.api_key is None
    # No credentials are required to construct the API, only to call this LLM.
    assert memory.collection_name == "mem0_memories"


def test_existing_providers_keep_original_from_config(monkeypatch):
    factory = Mock(return_value="original")
    monkeypatch.setattr(compat.Memory, "from_config", factory)
    for provider in ("openai", "litellm", "ollama", "not-a-provider"):
        config = {"llm": {"provider": provider, "config": {"model": "original-model"}}}
        assert compat.memory_from_config(config) == "original"
        factory.assert_called_with(config)


@pytest.mark.parametrize("config", [
    {"llm": {"provider": "unknown", "config": {}}},
    {"llm": {"provider": "openai-codex", "config": "not-a-dict"}},
    {"llm": {"provider": "openai-codex", "config": {}}, "vector_store": {"provider": "unknown", "config": {}}},
    {"llm": {"provider": "openai-codex", "config": {}}, "embedder": {"provider": "unknown", "config": {}}},
    {"llm": {"provider": "openai-codex", "config": {}}, "version": []},
])
def test_compatibility_schema_still_rejects_invalid_config(config):
    with pytest.raises(ValidationError):
        compat.CodexMemoryConfig(**config)


def test_factory_still_checks_base_llm_signature_and_api_key():
    compat.LlmFactory.register_provider("openai-codex", "services.codex_llm.CodexLLM")
    with pytest.raises(TypeError):
        compat.LlmFactory.create("openai-codex", {"invented_config": True})
    with pytest.raises(RuntimeError, match="not an API key"):
        compat.LlmFactory.create("openai-codex", {"api_key": "fake"})


def test_python_defaults_and_ollama_config_unchanged(monkeypatch):
    for key in ("MEM0_LLM_PROVIDER", "MEM0_LLM_MODEL", "MEM0_LLM_EXTRA_CONFIG", "MEM0_LLM_TEMPERATURE", "OPENAI_BASE_URL", "OPENAI_API_KEY"):
        monkeypatch.delenv(key, raising=False)
    assert get_config_from_env()["llm"] == {"provider": "openai", "config": {"model": "gpt-5"}}
    monkeypatch.setenv("MEM0_EMBEDDER_PROVIDER", "ollama")
    monkeypatch.setenv("MEM0_EMBEDDER_MODEL", "mxbai-embed-large")
    monkeypatch.setenv("MEM0_OLLAMA_HOST", "http://unchanged:11434")
    expected = get_config_from_env()["embedder"]
    monkeypatch.setenv("MEM0_LLM_PROVIDER", "openai-codex")
    assert get_config_from_env()["embedder"] == expected


def test_app_uses_opt_in_wrapper():
    import server
    app = server.create_app(startup_enabled=False)
    assert app.state.memory_factory is compat.memory_from_config
