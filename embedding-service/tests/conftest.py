from __future__ import annotations

import os
from typing import Any

import numpy as np
import pytest
from PIL import Image

from embedding_service.config import clear_settings_cache
from embedding_service.registry import clear_model_registry
from tests.support import TEST_MODEL_KEY, TEST_TOKEN


class FakeProcessor:
    def __init__(self) -> None:
        self.image_seq_length = None
        self.max_soft_tokens = None


class FakeSentenceTransformer:
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        self.args = args
        self.kwargs = kwargs
        self.processor = FakeProcessor()
        self.prompts = {
            "search": "search prompt",
            "clustering": "cluster prompt",
            "similarity": "similarity prompt",
            "document": "document prompt",
        }

    def encode(
        self,
        inputs=None,
        *,
        images=None,
        prompt_name=None,
        normalize_embeddings=True,
        convert_to_numpy=True,
        show_progress_bar=False,
        truncate_dim=None,
    ):
        assert normalize_embeddings is True
        assert convert_to_numpy is True
        assert show_progress_bar is False
        assert truncate_dim is not None

        raw_inputs = images if images is not None else inputs
        vectors = []
        for index, item in enumerate(raw_inputs):
            if isinstance(item, Image.Image):
                width, height = item.size
                vector = np.array([width, height, index + 1, 1], dtype=np.float32)
            else:
                text = str(item)
                if text == "__nan__":
                    vector = np.array([np.nan, 0, 0, 0], dtype=np.float32)
                elif text == "__inf__":
                    vector = np.array([np.inf, 0, 0, 0], dtype=np.float32)
                else:
                    prompt_factor = {
                        "search": 1.0,
                        "clustering": 2.0,
                        "similarity": 3.0,
                        "document": 4.0,
                    }[prompt_name]
                    vector = np.array(
                        [index + 1, len(text), prompt_factor, index + prompt_factor],
                        dtype=np.float32,
                    )
            vectors.append(vector[:truncate_dim])
        return np.stack(vectors)


@pytest.fixture(autouse=True)
def configure_test_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("EMBEDDING_INTERNAL_TOKEN", TEST_TOKEN)
    monkeypatch.setenv("EMBEDDING_MODELS", TEST_MODEL_KEY)
    clear_settings_cache()
    clear_model_registry()
    yield
    clear_settings_cache()
    clear_model_registry()


@pytest.fixture
def patch_fake_model(monkeypatch: pytest.MonkeyPatch) -> None:
    from embedding_service.models import embeddinggemma2

    monkeypatch.setattr(embeddinggemma2, "SentenceTransformer", FakeSentenceTransformer)
    monkeypatch.setattr(
        embeddinggemma2.torch.cuda,
        "is_bf16_supported",
        lambda: False,
    )
