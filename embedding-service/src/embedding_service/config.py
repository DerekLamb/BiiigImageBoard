from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
import os

DEFAULT_MODEL_KEY = "embeddinggemma-2_vis280_d768"

DEFAULT_DEVICE = "cpu"
DEFAULT_DTYPE = "fp32"
ALLOWED_DEVICES = ("cpu", "cuda", "auto")
ALLOWED_DTYPES = ("fp32", "bf16", "auto")


class ConfigError(ValueError):
    """Invalid embedding runtime configuration (device/dtype)."""


@dataclass(frozen=True)
class Settings:
    internal_token: str
    cache_dir: Path
    mongodb_uri: str | None
    mongodb_db: str
    embeddings_collection: str
    images_collection: str
    model_keys: tuple[str, ...]
    hf_home: Path | None
    device: str
    dtype: str


def _normalize_choice(env_name: str, value: str, allowed: tuple[str, ...]) -> str:
    normalized = value.strip().lower()
    if normalized not in allowed:
        raise ConfigError(
            f"{env_name}={value!r} is invalid; expected one of {', '.join(allowed)}"
        )
    return normalized


def normalize_device(value: str) -> str:
    return _normalize_choice("EMBEDDING_DEVICE", value, ALLOWED_DEVICES)


def normalize_dtype(value: str) -> str:
    normalized = value.strip().lower()
    if normalized == "fp16":
        # fp16 overflows EmbeddingGemma-2 activations and yields NaN/Inf vectors,
        # which the service rejects as non-finite. Never offer it as a dtype.
        raise ConfigError(
            "EMBEDDING_DTYPE=fp16 is not supported: fp16 overflows EmbeddingGemma-2 "
            "activations and returns NaN/Inf vectors. Use 'fp32' (default), or 'bf16' "
            "on a GPU where torch.cuda.is_bf16_supported() is true."
        )
    return _normalize_choice("EMBEDDING_DTYPE", normalized, ALLOWED_DTYPES)


def resolve_device(device: str) -> str:
    """Resolve 'auto' to cuda when available, else cpu. Other values pass through."""
    if device != "auto":
        return device
    import torch

    return "cuda" if torch.cuda.is_available() else "cpu"


def resolve_dtype(dtype: str) -> str:
    """Resolve 'auto' to bf16 only on a bf16-capable CUDA device, else fp32."""
    if dtype != "auto":
        return dtype
    import torch

    if torch.cuda.is_available() and torch.cuda.is_bf16_supported():
        return "bf16"
    return "fp32"


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    model_keys_value = os.getenv("EMBEDDING_MODELS", DEFAULT_MODEL_KEY)
    model_keys = tuple(
        model_key.strip() for model_key in model_keys_value.split(",") if model_key.strip()
    ) or (DEFAULT_MODEL_KEY,)

    hf_home_value = os.getenv("HF_HOME")

    internal_token = os.getenv("EMBEDDING_INTERNAL_TOKEN")
    if not internal_token:
        raise RuntimeError(
            "EMBEDDING_INTERNAL_TOKEN must be set; the embedding service refuses to "
            "start without an internal token"
        )

    return Settings(
        internal_token=internal_token,
        cache_dir=Path(os.getenv("EMBEDDING_CACHE_DIR", "/data")),
        mongodb_uri=os.getenv("MONGODB_URI"),
        mongodb_db=os.getenv("MONGODB_DB", "bib"),
        embeddings_collection=os.getenv("EMBEDDINGS_COLLECTION", "embeddings"),
        images_collection=os.getenv("IMAGES_COLLECTION", "testimages"),
        model_keys=model_keys,
        hf_home=Path(hf_home_value) if hf_home_value else None,
        device=normalize_device(os.getenv("EMBEDDING_DEVICE", DEFAULT_DEVICE)),
        dtype=normalize_dtype(os.getenv("EMBEDDING_DTYPE", DEFAULT_DTYPE)),
    )


def clear_settings_cache() -> None:
    get_settings.cache_clear()
