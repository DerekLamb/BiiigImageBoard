from __future__ import annotations

import math

import numpy as np
import pytest

from embedding_service.vectors import (
    NonFiniteVectorError,
    assert_finite,
    decode_fp16_base64,
    encode_fp16_base64,
    l2_normalize,
)


def test_l2_normalize_returns_unit_vector() -> None:
    normalized = l2_normalize(np.array([3.0, 4.0], dtype=np.float32))
    assert np.allclose(normalized, np.array([0.6, 0.8], dtype=np.float32))
    assert math.isclose(float(np.linalg.norm(normalized)), 1.0, rel_tol=1e-6)


@pytest.mark.parametrize(
    "values",
    [
        np.array([np.nan, 1.0], dtype=np.float32),
        np.array([np.inf, 1.0], dtype=np.float32),
        np.array([-np.inf, 1.0], dtype=np.float32),
    ],
)
def test_assert_finite_rejects_nan_and_inf(values: np.ndarray) -> None:
    with pytest.raises(NonFiniteVectorError):
        assert_finite(values)


def test_fp16_base64_roundtrip() -> None:
    original = np.array([0.0, 1.0, -2.5, 0.33325195], dtype=np.float32)
    payload = encode_fp16_base64(original)
    restored = decode_fp16_base64(payload)
    assert np.allclose(restored, original, atol=1e-4)
