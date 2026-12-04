from __future__ import annotations

import json
import logging
import os
from collections.abc import Callable
from typing import Any

from fastapi import FastAPI, HTTPException, Request

from .memory_policy import DEFAULT_MEMORY_INSTRUCTIONS
from .tracing import trace_backend_operation


MemoryFactory = Callable[[dict[str, Any]], Any]
_SENSITIVE_CONFIG_KEYS = {
    "api_key",
    "authorization",
    "password",
    "secret",
    "token",
}


def get_config_from_env() -> dict[str, Any]:
    """Build the mem0 ``MemoryConfig``-compatible dict from environment variables.

    Returns
    -------
    dict[str, Any]
        Keys understood by :func:`Memory.from_config`:

        * ``version`` — config schema version (default ``"v1.1"``).
        * ``vector_store`` — ``{"provider": ..., "config": {...}}``.
          When *provider* is ``"pgvector"`` the config block includes
          ``host``, ``port``, ``dbname``, ``user``, ``password``,
          ``collection_name``, ``embedding_model_dims`` (env
          ``MEM0_EMBEDDING_MODEL_DIMS``, default ``1536``),
          ``diskann`` (env ``MEM0_PGVECTOR_DISKANN``, default
          ``false``), and ``hnsw`` (env ``MEM0_PGVECTOR_HNSW``,
          default ``false``).
        * ``llm`` — provider + config dict with model, temperature, api_key.
        * ``embedder`` — provider + config dict with model, api_key.
        * ``history_db_path`` — path to the history SQLite store.
        * ``visit_db_path`` — path to the visit telemetry SQLite store.
        * ``custom_instructions`` — shared extraction policy, overridable with
          ``MEM0_CUSTOM_INSTRUCTIONS`` (an empty value disables the addition).
    """
    config: dict[str, Any] = {"version": "v1.1"}

    vector_provider = os.environ.get("MEM0_VECTOR_PROVIDER", "pgvector")
    vector_store: dict[str, Any] = {"provider": vector_provider}
    if vector_provider == "pgvector":
        vector_store["config"] = {
            "host": os.environ.get("POSTGRES_HOST", "localhost"),
            "port": int(os.environ.get("POSTGRES_PORT", "5432")),
            "dbname": os.environ.get("POSTGRES_DB", "postgres"),
            "user": os.environ.get("POSTGRES_USER", "postgres"),
            "password": os.environ.get("POSTGRES_PASSWORD", "postgres"),
            "collection_name": os.environ.get("POSTGRES_COLLECTION", "mem0_memories"),
            "embedding_model_dims": int(
                os.environ.get("MEM0_EMBEDDING_MODEL_DIMS", "1536")
            ),
            "diskann": os.environ.get("MEM0_PGVECTOR_DISKANN", "false").lower()
            in {"1", "true", "yes"},
            "hnsw": os.environ.get("MEM0_PGVECTOR_HNSW", "false").lower()
            in {"1", "true", "yes"},
        }
    config["vector_store"] = vector_store

    llm_provider = os.environ.get("MEM0_LLM_PROVIDER", "openai")
    default_model = "gpt-5"
    if llm_provider == "openai-codex":
        from .codex_llm import DEFAULT_MODEL
        default_model = DEFAULT_MODEL
    llm_config: dict[str, Any] = {"model": os.environ.get("MEM0_LLM_MODEL", default_model)}
    temperature = os.environ.get("MEM0_LLM_TEMPERATURE")
    if temperature is not None:
        llm_config["temperature"] = float(temperature)
    openai_base_url=os.environ.get("OPENAI_BASE_URL")
    if openai_base_url and llm_provider != "openai-codex":
        llm_config["openai_base_url"] = openai_base_url
    extra_config_json = os.environ.get("MEM0_LLM_EXTRA_CONFIG")
    if extra_config_json:
        try:
            extra_config = json.loads(extra_config_json)
            if isinstance(extra_config, dict):
                llm_config.update(extra_config)
            else:
                logging.warning(
                    "MEM0_LLM_EXTRA_CONFIG must be a JSON object; ignoring non-object value."
                )
        except json.JSONDecodeError:
            logging.warning(
                "Failed to parse MEM0_LLM_EXTRA_CONFIG: %s", extra_config_json
            )

    if llm_provider == "openai":
        api_key = os.environ.get("OPENAI_API_KEY")
        if api_key:
            llm_config["api_key"] = api_key
    config["llm"] = {"provider": llm_provider, "config": llm_config}

    embedder_provider = os.environ.get("MEM0_EMBEDDER_PROVIDER", "openai")
    embedder: dict[str, Any] = {"provider": embedder_provider}
    if embedder_provider:
        embedder_config: dict[str, Any] = {}
        embedder_model = os.environ.get("MEM0_EMBEDDER_MODEL")
        if embedder_model:
            embedder_config["model"] = embedder_model
        ollama_url = os.environ.get("MEM0_OLLAMA_HOST")
        if ollama_url:
            embedder_config["ollama_base_url"] = ollama_url
        embedder["config"] = embedder_config



    if embedder_provider == "openai":
        api_key = os.environ.get("OPENAI_API_KEY")
        if api_key:
            embedder.setdefault("config", {})["api_key"] = api_key
    config["embedder"] = embedder
    config["history_db_path"] = os.environ.get(
        "MEM0_HISTORY_DB_PATH", "/var/lib/mem0/history.db"
    )
    config["visit_db_path"] = os.environ.get(
        "MEM0_VISIT_DB_PATH", "/var/lib/mem0/visits.db"
    )
    config["custom_instructions"] = os.environ.get(
        "MEM0_CUSTOM_INSTRUCTIONS", DEFAULT_MEMORY_INSTRUCTIONS
    )
    return config


def validate_memory_config(config: dict[str, Any]) -> None:
    if config.get("llm", {}).get("provider") == "openai" and not config.get(
        "llm", {}
    ).get("config", {}).get("api_key"):
        raise RuntimeError(
            "OPENAI_API_KEY environment variable is required but not set. "
            "Please set OPENAI_API_KEY or configure a non-OpenAI provider."
        )


def build_memory_instance(config: dict[str, Any], memory_factory: MemoryFactory) -> Any:
    trace_backend_operation("memory.initialize", version=config.get("version"))
    logging.info("Initializing mem0 with config: %s", _sanitize_config_for_log(config))
    validate_memory_config(config)
    try:
        memory_instance = memory_factory(config)
    except Exception as exc:
        logging.error("Failed to initialize Memory: %s", exc)
        logging.error(
            "Please check your configuration and ensure all required services are running."
        )
        raise RuntimeError("Failed to initialize Memory instance.") from exc

    logging.info("Memory instance initialized successfully")
    return memory_instance


def _sanitize_config_for_log(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            key: (
                "[REDACTED]"
                if _is_sensitive_config_key(key)
                else _sanitize_config_for_log(nested_value)
            )
            for key, nested_value in value.items()
        }
    if isinstance(value, list):
        return [_sanitize_config_for_log(item) for item in value]
    return value


def _is_sensitive_config_key(key: str) -> bool:
    normalized_key = key.strip().casefold()
    return any(
        sensitive_key in normalized_key for sensitive_key in _SENSITIVE_CONFIG_KEYS
    )


def initialize_memory(app: FastAPI, config: dict[str, Any] | None = None) -> Any:
    """Build a mem0 instance and install it as the application's runtime state.

    A non-empty explicit *config* takes precedence; ``None`` or an empty dict
    reloads configuration from the environment. If ``custom_instructions`` is
    omitted, use ``MEM0_CUSTOM_INSTRUCTIONS`` or the checked-in policy. An
    explicit string (including an empty string) or ``None`` takes precedence;
    empty/null values retain the SDK's native extraction instructions only.
    The caller's config is not mutated. The function replaces
    ``app.state.memory`` and ``app.state.memory_config`` only after memory
    construction succeeds, so a failure leaves any existing runtime state
    unchanged.

    Returns:
        The initialized memory instance stored on the application.

    Raises:
        RuntimeError: If configuration validation or memory construction fails.
        ValueError: If an environment-backed numeric setting is invalid.
        AttributeError: If the application has no ``memory_factory`` state.
    """
    resolved_config = dict(config) if config else get_config_from_env()
    resolved_config.setdefault(
        "custom_instructions",
        os.environ.get("MEM0_CUSTOM_INSTRUCTIONS", DEFAULT_MEMORY_INSTRUCTIONS),
    )
    memory_instance = build_memory_instance(resolved_config, app.state.memory_factory)
    app.state.memory = memory_instance
    app.state.memory_config = resolved_config
    return memory_instance


def get_memory_instance(request: Request) -> Any:
    memory_instance = getattr(request.app.state, "memory", None)
    if memory_instance is None:
        raise HTTPException(
            status_code=503, detail="Memory instance is not initialized."
        )
    return memory_instance


def get_runtime_options() -> dict[str, Any]:
    return {
        "host": os.environ.get("MEM0_HOST", "0.0.0.0"),
        "port": int(os.environ.get("MEM0_PORT", "8000")),
        "workers": int(os.environ.get("MEM0_WORKERS", "1")),
        "log_level": os.environ.get("MEM0_LOG_LEVEL", "info"),
    }


def get_admin_runtime_options() -> dict[str, Any]:
    """Return admin-specific runtime option defaults from environment.

    Returns
    -------
    dict[str, Any]
        Keys:
        - ``visit_db_path`` — path to the SQLite visit telemetry store
        - ``admin_page_size_default`` — default items per page for admin list
        - ``admin_page_size_max`` — maximum allowed items per page
    """
    return {
        "visit_db_path": os.environ.get(
            "MEM0_VISIT_DB_PATH", "/var/lib/mem0/visits.db"
        ),
        "admin_page_size_default": int(
            os.environ.get("MEM0_ADMIN_PAGE_SIZE_DEFAULT", "20")
        ),
        "admin_page_size_max": int(
            os.environ.get("MEM0_ADMIN_PAGE_SIZE_MAX", "100")
        ),
    }
