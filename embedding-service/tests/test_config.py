from __future__ import annotations

import torch
import pytest

from embedding_service import config
from embedding_service.config import (
    ConfigError,
    get_settings,
    normalize_device,
    normalize_dtype,
    resolve_device,
    resolve_dtype,
)


def test_defaults_are_cpu_and_fp32(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("EMBEDDING_DEVICE", raising=False)
    monkeypatch.delenv("EMBEDDING_DTYPE", raising=False)
    config.clear_settings_cache()

    settings = get_settings()

    assert settings.device == "cpu"
    assert settings.dtype == "fp32"


def test_env_overrides_device_and_dtype(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("EMBEDDING_DEVICE", "cuda")
    monkeypatch.setenv("EMBEDDING_DTYPE", "bf16")
    config.clear_settings_cache()

    settings = get_settings()

    assert settings.device == "cuda"
    assert settings.dtype == "bf16"


def test_fp16_is_rejected_with_nan_explanation() -> None:
    with pytest.raises(ConfigError, match="NaN"):
        normalize_dtype("fp16")


def test_fp16_env_is_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("EMBEDDING_DTYPE", "fp16")
    config.clear_settings_cache()

    with pytest.raises(ConfigError, match="NaN"):
        get_settings()


def test_invalid_device_is_rejected() -> None:
    with pytest.raises(ConfigError):
        normalize_device("tpu")


def test_invalid_dtype_is_rejected() -> None:
    with pytest.raises(ConfigError):
        normalize_dtype("int8")


def test_normalization_is_case_insensitive() -> None:
    assert normalize_device(" CUDA ") == "cuda"
    assert normalize_dtype("BF16") == "bf16"


def test_resolve_dtype_auto_is_bf16_on_bf16_capable_cuda(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "is_bf16_supported", lambda: True)

    assert resolve_dtype("auto") == "bf16"


def test_resolve_dtype_auto_is_fp32_without_cuda(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)

    assert resolve_dtype("auto") == "fp32"


def test_resolve_dtype_auto_is_fp32_when_bf16_unsupported(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    monkeypatch.setattr(torch.cuda, "is_bf16_supported", lambda: False)

    assert resolve_dtype("auto") == "fp32"


def test_resolve_device_auto_follows_cuda_availability(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(torch.cuda, "is_available", lambda: True)
    assert resolve_device("auto") == "cuda"

    monkeypatch.setattr(torch.cuda, "is_available", lambda: False)
    assert resolve_device("auto") == "cpu"


def test_explicit_values_pass_through() -> None:
    assert resolve_dtype("fp32") == "fp32"
    assert resolve_dtype("bf16") == "bf16"
    assert resolve_device("cpu") == "cpu"
    assert resolve_device("cuda") == "cuda"
