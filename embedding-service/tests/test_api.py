from __future__ import annotations

import base64
import io

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from embedding_service.config import clear_settings_cache, get_settings
from embedding_service.main import app
from embedding_service.models.embeddinggemma2 import EmbeddingGemma2Adapter
from embedding_service.vectors import decode_fp16_base64
from tests.support import TEST_MODEL_KEY, TEST_TOKEN


client = TestClient(app)


def _auth_headers() -> dict[str, str]:
    return {"X-Internal-Token": TEST_TOKEN}


def _make_png_bytes(width: int = 2, height: int = 3) -> bytes:
    image = Image.new("RGB", (width, height), color=(10, 20, 30))
    buffer = io.BytesIO()
    image.save(buffer, format="PNG")
    return buffer.getvalue()


def test_model_key_parser_accepts_contract_shape() -> None:
    parsed = EmbeddingGemma2Adapter.parse_model_key(TEST_MODEL_KEY)
    assert parsed.model_key == TEST_MODEL_KEY
    assert parsed.vision_tokens == 16
    assert parsed.dim == 4


def test_health_requires_auth() -> None:
    response = client.get("/health")
    assert response.status_code == 401
    assert response.json() == {"detail": "Unauthorized"}


def test_settings_refuse_to_start_without_internal_token(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("EMBEDDING_INTERNAL_TOKEN", raising=False)
    clear_settings_cache()
    with pytest.raises(RuntimeError, match="EMBEDDING_INTERNAL_TOKEN"):
        get_settings()
    clear_settings_cache()


def test_health_lists_configured_models() -> None:
    response = client.get("/health", headers=_auth_headers())
    assert response.status_code == 200
    assert response.json() == {
        "ok": True,
        "models": [
            {
                "model_key": TEST_MODEL_KEY,
                "dim": 4,
                "modalities": ["text", "image"],
            }
        ],
    }


def test_embed_texts_preserves_order_and_shape(patch_fake_model) -> None:
    response = client.post(
        "/embed/texts",
        headers=_auth_headers(),
        json={
            "model_key": TEST_MODEL_KEY,
            "task": "search",
            "texts": ["short", "much longer text"],
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["model_key"] == TEST_MODEL_KEY
    assert payload["dim"] == 4
    assert payload["count"] == 2
    assert len(payload["vectors_fp16_b64"]) == 2

    decoded = [decode_fp16_base64(vector_b64) for vector_b64 in payload["vectors_fp16_b64"]]
    assert all(vector.shape == (4,) for vector in decoded)
    assert np.isclose(np.linalg.norm(decoded[0]), 1.0, atol=1e-3)
    assert np.isclose(np.linalg.norm(decoded[1]), 1.0, atol=1e-3)
    assert not np.allclose(decoded[0], decoded[1])


def test_embed_images_returns_expected_shape(patch_fake_model) -> None:
    image_bytes = _make_png_bytes()
    response = client.post(
        "/embed/images",
        headers=_auth_headers(),
        json={
            "model_key": TEST_MODEL_KEY,
            "images": [
                {
                    "id": "image-1",
                    "data_b64": base64.b64encode(image_bytes).decode("ascii"),
                }
            ],
        },
    )

    assert response.status_code == 200
    payload = response.json()
    assert payload["model_key"] == TEST_MODEL_KEY
    assert payload["dim"] == 4
    assert payload["count"] == 1
    decoded = decode_fp16_base64(payload["vectors_fp16_b64"][0])
    assert decoded.shape == (4,)
    assert np.isclose(np.linalg.norm(decoded), 1.0, atol=1e-3)


def test_embed_texts_rejects_non_finite_vectors(patch_fake_model) -> None:
    response = client.post(
        "/embed/texts",
        headers=_auth_headers(),
        json={
            "model_key": TEST_MODEL_KEY,
            "task": "search",
            "texts": ["__nan__"],
        },
    )

    assert response.status_code == 500
    assert response.json() == {"detail": "Embedding output contained NaN or Inf values"}
