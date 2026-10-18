from __future__ import annotations

from dataclasses import dataclass
import inspect
import io
import re
from threading import Lock
from typing import Any

import numpy as np
from PIL import Image
from sentence_transformers import SentenceTransformer
import torch

from embedding_service.config import get_settings, resolve_device, resolve_dtype
from embedding_service.models.base import BaseEmbeddingAdapter, EmbeddingTask, ModelDescriptor
from embedding_service.vectors import assert_finite, l2_normalize

MODEL_NAME = "google/embeddinggemma-2"
# Informational revision recorded in the bundle manifest. Bump this when the
# pinned weights change so bundles can be told apart without a re-read.
MODEL_REVISION = "main"
TORCH_DTYPES = {"fp32": torch.float32, "bf16": torch.bfloat16}
MODEL_KEY_PATTERN = re.compile(r"^embeddinggemma-2_vis(?P<vision_tokens>\d+)_d(?P<dim>\d+)$")
PROMPT_CANDIDATES: dict[EmbeddingTask, tuple[str, ...]] = {
    "search": ("search", "retrieval_query", "query", "search_query"),
    "clustering": ("clustering", "cluster", "clustering_query"),
    "similarity": ("similarity", "semantic_similarity", "sts"),
    "document": ("document", "retrieval_document", "passage", "doc"),
}


@dataclass(frozen=True)
class ParsedModelKey:
    model_key: str
    vision_tokens: int
    dim: int

    def to_descriptor(self) -> ModelDescriptor:
        return ModelDescriptor(
            model_key=self.model_key,
            dim=self.dim,
            vision_tokens=self.vision_tokens,
        )


class EmbeddingGemma2Adapter(BaseEmbeddingAdapter):
    model_name = MODEL_NAME
    model_revision = MODEL_REVISION

    @classmethod
    def parse_model_key(cls, model_key: str) -> ParsedModelKey:
        match = MODEL_KEY_PATTERN.fullmatch(model_key)
        if match is None:
            raise ValueError(
                "model_key must match embeddinggemma-2_vis{visionTokens}_d{dim}"
            )

        vision_tokens = int(match.group("vision_tokens"))
        dim = int(match.group("dim"))
        if vision_tokens <= 0 or dim <= 0:
            raise ValueError("vision_tokens and dim must both be positive integers")

        return ParsedModelKey(model_key=model_key, vision_tokens=vision_tokens, dim=dim)

    def __init__(
        self, model_key: str, device: str | None = None, dtype: str | None = None
    ) -> None:
        super().__init__(self.parse_model_key(model_key).to_descriptor())
        if device is None or dtype is None:
            settings = get_settings()
            if device is None:
                device = settings.device
            if dtype is None:
                dtype = settings.dtype
        self._device = resolve_device(device)
        self._dtype = resolve_dtype(dtype)
        self._prompt_name_by_task: dict[EmbeddingTask, str] | None = None
        self._inference_lock = Lock()

    @property
    def device(self) -> str:
        return self._device

    @property
    def dtype(self) -> str:
        return self._dtype

    def _load_model(self):
        model = SentenceTransformer(
            MODEL_NAME,
            device=self._device,
            model_kwargs={"torch_dtype": TORCH_DTYPES[self._dtype]},
            config_kwargs={"audio_config": None},
        )
        self._apply_vision_tokens(model)
        self._prompt_name_by_task = self._resolve_prompt_names(model)
        return model

    def embed_texts(self, texts: list[str], task: EmbeddingTask) -> np.ndarray:
        model = self.get_or_load_model()
        prompt_name = self._get_prompt_name(task)
        with self._inference_lock:
            vectors = self._encode(
                model,
                texts,
                prompt_name=prompt_name,
                normalize_embeddings=True,
                truncate_dim=self.dim,
            )
        return self._prepare_vectors(vectors, expected_count=len(texts))

    def embed_images(self, image_bytes: list[bytes]) -> np.ndarray:
        model = self.get_or_load_model()
        images = [Image.open(io.BytesIO(blob)).convert("RGB") for blob in image_bytes]
        try:
            with self._inference_lock:
                vectors = self._encode(
                    model,
                    images=images,
                    normalize_embeddings=True,
                    truncate_dim=self.dim,
                )
        finally:
            for image in images:
                image.close()
        return self._prepare_vectors(vectors, expected_count=len(image_bytes))

    def _prepare_vectors(self, vectors: Any, expected_count: int) -> np.ndarray:
        array = np.asarray(vectors, dtype=np.float32)
        if array.ndim == 1:
            array = array.reshape(1, -1)

        if array.shape[0] != expected_count:
            raise RuntimeError(
                f"Model returned {array.shape[0]} vectors for {expected_count} inputs"
            )
        if array.shape[1] != self.dim:
            raise RuntimeError(f"Model returned dim {array.shape[1]}, expected {self.dim}")

        normalized = l2_normalize(array)
        assert_finite(normalized)
        return normalized

    def _get_prompt_name(self, task: EmbeddingTask) -> str:
        if self._prompt_name_by_task is None:
            self.get_or_load_model()
        assert self._prompt_name_by_task is not None
        return self._prompt_name_by_task[task]

    def _resolve_prompt_names(self, model: SentenceTransformer) -> dict[EmbeddingTask, str]:
        prompts = getattr(model, "prompts", None) or {}
        if not prompts:
            raise RuntimeError("The embedding model did not expose a prompt table")

        normalized_to_actual = {self._normalize_prompt_key(key): key for key in prompts}
        resolved: dict[EmbeddingTask, str] = {}
        for task, candidates in PROMPT_CANDIDATES.items():
            actual = prompts.get(task)
            if actual is not None:
                resolved[task] = task
                continue

            for candidate in candidates:
                matched_key = normalized_to_actual.get(self._normalize_prompt_key(candidate))
                if matched_key is not None:
                    resolved[task] = matched_key
                    break
            else:
                raise RuntimeError(f"Unable to resolve prompt for task '{task}' from model prompts")

        return resolved

    @staticmethod
    def _normalize_prompt_key(value: str) -> str:
        return re.sub(r"[^a-z0-9]+", "", value.lower())

    def _apply_vision_tokens(self, model: SentenceTransformer) -> None:
        updated = False
        for processor in self._iter_processors(model):
            for attr_name in ("image_seq_length", "max_soft_tokens"):
                if hasattr(processor, attr_name):
                    setattr(processor, attr_name, self.vision_tokens)
                    updated = True
        if not updated:
            raise RuntimeError(
                "Unable to configure image_seq_length/max_soft_tokens for embeddinggemma-2"
            )

    def _iter_processors(self, model: SentenceTransformer):
        seen: set[int] = set()
        candidates = [getattr(model, "processor", None)]

        if hasattr(model, "_first_module"):
            try:
                first_module = model._first_module()
            except Exception:
                first_module = None
            candidates.append(getattr(first_module, "processor", None))

        for _, module in getattr(model, "named_modules", lambda: [])():
            candidates.append(getattr(module, "processor", None))

        for processor in candidates:
            if processor is None:
                continue
            for candidate in (processor, getattr(processor, "image_processor", None)):
                if candidate is None:
                    continue
                candidate_id = id(candidate)
                if candidate_id in seen:
                    continue
                seen.add(candidate_id)
                yield candidate

    @staticmethod
    def _encode(model: SentenceTransformer, inputs: Any = None, **kwargs: Any):
        signature = inspect.signature(model.encode)
        parameters = signature.parameters
        encode_kwargs = {
            "normalize_embeddings": kwargs["normalize_embeddings"],
            "convert_to_numpy": True,
            "show_progress_bar": False,
        }
        if "truncate_dim" in parameters:
            encode_kwargs["truncate_dim"] = kwargs["truncate_dim"]
        if "prompt_name" in kwargs and "prompt_name" in parameters:
            encode_kwargs["prompt_name"] = kwargs["prompt_name"]
        if "images" in kwargs:
            if "images" in parameters:
                encode_kwargs["images"] = kwargs["images"]
                return model.encode(**encode_kwargs)
            return model.encode(kwargs["images"], **encode_kwargs)
        return model.encode(inputs, **encode_kwargs)
