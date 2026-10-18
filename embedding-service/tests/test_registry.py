from __future__ import annotations

import threading
import time

import pytest

from embedding_service import registry
from embedding_service.registry import ModelRegistry
from tests.support import TEST_MODEL_KEY


def test_get_model_builds_one_adapter_under_concurrency(monkeypatch: pytest.MonkeyPatch) -> None:
    built: list[str] = []

    class SlowAdapter:
        def __init__(self, model_key: str) -> None:
            time.sleep(0.05)
            built.append(model_key)

    # Slow construction widens the window a cold-request race would hit.
    monkeypatch.setattr(registry, "EmbeddingGemma2Adapter", SlowAdapter)

    model_registry = ModelRegistry((TEST_MODEL_KEY,))
    results: list[object] = []
    start_barrier = threading.Barrier(8)

    def worker() -> None:
        start_barrier.wait()
        results.append(model_registry.get_model(TEST_MODEL_KEY))

    threads = [threading.Thread(target=worker) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert built == [TEST_MODEL_KEY]
    assert len({id(result) for result in results}) == 1


def test_get_model_rejects_unsupported_key() -> None:
    model_registry = ModelRegistry((TEST_MODEL_KEY,))

    with pytest.raises(KeyError):
        model_registry.get_model("embeddinggemma-2_vis16_d999")
