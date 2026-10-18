from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
import os

DEFAULT_MODEL_KEY = "embeddinggemma-2_vis280_d768"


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
    )


def clear_settings_cache() -> None:
    get_settings.cache_clear()
