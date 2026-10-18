from __future__ import annotations

import base64

import numpy as np


class NonFiniteVectorError(ValueError):
    """Raised when an embedding contains NaN or infinite values."""


def assert_finite(vectors: np.ndarray) -> None:
    if not np.isfinite(vectors).all():
        raise NonFiniteVectorError("Embedding output contained NaN or Inf values")


def l2_normalize(vectors: np.ndarray) -> np.ndarray:
    array = np.asarray(vectors, dtype=np.float32)
    was_1d = array.ndim == 1
    if was_1d:
        array = array.reshape(1, -1)

    norms = np.linalg.norm(array, axis=1, keepdims=True)
    safe_norms = np.where(norms == 0.0, 1.0, norms)
    normalized = array / safe_norms
    return normalized[0] if was_1d else normalized


def encode_fp16_base64(vector: np.ndarray) -> str:
    array = np.asarray(vector, dtype=np.float32)
    assert_finite(array)
    half_le = np.asarray(array, dtype="<f2")
    return base64.b64encode(half_le.tobytes()).decode("ascii")


def encode_vectors_fp16_base64(vectors: np.ndarray) -> list[str]:
    array = np.asarray(vectors, dtype=np.float32)
    if array.ndim == 1:
        array = array.reshape(1, -1)
    assert_finite(array)
    return [encode_fp16_base64(vector) for vector in array]


def decode_fp16_base64(payload: str) -> np.ndarray:
    raw = base64.b64decode(payload)
    return np.frombuffer(raw, dtype="<f2").astype(np.float32)
