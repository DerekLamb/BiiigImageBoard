from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from threading import Lock
from typing import Literal

import numpy as np

EmbeddingTask = Literal["search", "clustering", "similarity", "document"]


@dataclass(frozen=True)
class ModelDescriptor:
    model_key: str
    dim: int
    vision_tokens: int
    modalities: tuple[str, ...] = ("text", "image")


class BaseEmbeddingAdapter(ABC):
    # Manifest metadata recorded by the GPU builder (embedding_service.builder).
    # Adapters override these so a bundle records exactly what produced it.
    model_name: str = "unknown"
    model_revision: str = "unknown"

    def __init__(self, descriptor: ModelDescriptor) -> None:
        self.descriptor = descriptor
        self._model = None
        self._load_lock = Lock()

    @property
    def model_key(self) -> str:
        return self.descriptor.model_key

    @property
    def dim(self) -> int:
        return self.descriptor.dim

    @property
    def vision_tokens(self) -> int:
        return self.descriptor.vision_tokens

    @property
    def modalities(self) -> tuple[str, ...]:
        return self.descriptor.modalities

    def get_or_load_model(self):
        if self._model is None:
            with self._load_lock:
                if self._model is None:
                    self._model = self._load_model()
        return self._model

    @abstractmethod
    def _load_model(self):
        raise NotImplementedError

    @abstractmethod
    def embed_texts(self, texts: list[str], task: EmbeddingTask) -> np.ndarray:
        raise NotImplementedError

    @abstractmethod
    def embed_images(self, image_bytes: list[bytes]) -> np.ndarray:
        raise NotImplementedError
