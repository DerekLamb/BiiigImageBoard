from __future__ import annotations

from functools import lru_cache
from threading import Lock

from embedding_service.config import get_settings
from embedding_service.models.base import ModelDescriptor
from embedding_service.models.embeddinggemma2 import EmbeddingGemma2Adapter


class ModelRegistry:
    def __init__(self, model_keys: tuple[str, ...]) -> None:
        self._model_keys = model_keys
        self._models: dict[str, EmbeddingGemma2Adapter] = {}
        self._models_lock = Lock()

    def list_models(self) -> list[ModelDescriptor]:
        return [EmbeddingGemma2Adapter.parse_model_key(model_key).to_descriptor() for model_key in self._model_keys]

    def get_model(self, model_key: str) -> EmbeddingGemma2Adapter:
        if model_key not in self._model_keys:
            raise KeyError(f"Unsupported model_key: {model_key}")
        cached = self._models.get(model_key)
        if cached is not None:
            return cached
        # Double-checked locking: two concurrent cold requests must build (and
        # then load) the adapter once, not once per request.
        with self._models_lock:
            cached = self._models.get(model_key)
            if cached is None:
                cached = EmbeddingGemma2Adapter(model_key)
                self._models[model_key] = cached
            return cached


@lru_cache(maxsize=1)
def get_model_registry() -> ModelRegistry:
    settings = get_settings()
    return ModelRegistry(settings.model_keys)


def clear_model_registry() -> None:
    get_model_registry.cache_clear()
