"""Narrow compatibility seam for mem0ai 2.0.7's static provider validator."""
from __future__ import annotations

from mem0 import Memory
from mem0.configs.base import MemoryConfig
from mem0.llms.configs import LlmConfig
from mem0.utils.factory import LlmFactory
from pydantic import Field, field_validator


class CodexLlmConfig(LlmConfig):
    @field_validator("config")
    @classmethod
    def validate_config(cls, value, info):
        if info.data.get("provider") == "openai-codex":
            return value
        return super().validate_config(value, info)


class CodexMemoryConfig(MemoryConfig):
    llm: CodexLlmConfig = Field(default_factory=CodexLlmConfig)


def memory_from_config(config: dict):
    if config.get("llm", {}).get("provider") != "openai-codex":
        return Memory.from_config(config)
    LlmFactory.register_provider("openai-codex", "services.codex_llm.CodexLLM")
    return Memory(CodexMemoryConfig(**config))
