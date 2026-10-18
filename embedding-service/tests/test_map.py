from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from embedding_service.config import get_settings
from embedding_service.main import app
from embedding_service.map import (
    CosineUmapProjector,
    MapEngine,
    MapFitError,
    MapNotFittedError,
    NOISE_CLUSTER_ID,
    mean_cosine_distance,
    name_clusters,
)
from embedding_service.schemas import MapFitParams, MapFitResponse
from tests.support import TEST_MODEL_KEY, TEST_TOKEN


client = TestClient(app)


def _auth_headers() -> dict[str, str]:
    return {"X-Internal-Token": TEST_TOKEN}


class FakeProjector:
    """Deterministic stand-in for UMAP: slice the leading dimensions."""

    def __init__(self, n_components: int, params: MapFitParams) -> None:
        self.n_components = n_components
        self.params = params

    def fit_transform(self, vectors: np.ndarray) -> np.ndarray:
        return np.asarray(vectors[:, : self.n_components], dtype=np.float32)

    def transform(self, vectors: np.ndarray) -> np.ndarray:
        return np.asarray(vectors[:, : self.n_components], dtype=np.float32)


class FakeStore:
    def __init__(
        self,
        embeddings: dict[str, np.ndarray],
        prompts: dict[str, str] | None = None,
    ) -> None:
        self._embeddings = {key: np.asarray(value, dtype=np.float32) for key, value in embeddings.items()}
        self._prompts = dict(prompts or {})

    def load_embeddings(self, model_key: str) -> list[tuple[str, np.ndarray]]:
        return [(key, value.copy()) for key, value in self._embeddings.items()]

    def load_prompts(self, image_ids) -> dict[str, str]:
        return {image_id: self._prompts[image_id] for image_id in image_ids if image_id in self._prompts}


# Two well-separated blobs plus one far outlier. HDBSCAN reliably returns two
# clusters and one noise point for this layout, so the noise path is exercised
# without depending on random data.
_BLOB_A = [(0.0, 0.0), (0.1, 0.0), (0.0, 0.1), (0.1, 0.1), (0.05, 0.05), (-0.05, 0.05)]
_BLOB_B = [(1.0, 1.0), (1.1, 1.0), (1.0, 1.1), (1.1, 1.1), (1.05, 1.05), (0.95, 1.05)]
_OUTLIER = [(5.0, 5.0)]


def _clustered_embeddings() -> tuple[dict[str, np.ndarray], dict[str, str]]:
    embeddings: dict[str, np.ndarray] = {}
    prompts: dict[str, str] = {}
    # Each blob repeats its distinctive term so TF-IDF ranks it first.
    for index, (x, y) in enumerate(_BLOB_A):
        embeddings[f"a{index}"] = np.array([x, y, 0.01 * index, 0.0], dtype=np.float32)
        prompts[f"a{index}"] = "lighthouse lighthouse night coast"
    for index, (x, y) in enumerate(_BLOB_B):
        embeddings[f"b{index}"] = np.array([x, y, 0.01 * index, 0.0], dtype=np.float32)
        prompts[f"b{index}"] = "portrait portrait person studio"
    embeddings["noise"] = np.array([*_OUTLIER[0], 0.0, 0.0], dtype=np.float32)
    prompts["noise"] = "one off random"
    return embeddings, prompts


def _build_engine(store: FakeStore, cache_dir: Path) -> MapEngine:
    return MapEngine(store=store, projector_factory=FakeProjector, cache_dir=cache_dir)


def _refit_params() -> MapFitParams:
    return MapFitParams(cluster_dim=2, min_cluster_size=3, density_k=4)


def test_mean_cosine_distance_is_one_for_orthogonal_vectors() -> None:
    identity = np.eye(3, dtype=np.float32)
    density = mean_cosine_distance(identity, 2)
    assert np.allclose(density, 1.0, atol=1e-6)


def test_mean_cosine_distance_can_target_a_subset_of_rows() -> None:
    identity = np.eye(3, dtype=np.float32)
    density = mean_cosine_distance(identity, 2, row_indices=[0, 2])
    assert density.shape == (2,)
    assert np.allclose(density, 1.0, atol=1e-6)


def test_mean_cosine_distance_clamps_k_to_available_neighbours() -> None:
    two = np.eye(2, dtype=np.float32)
    density = mean_cosine_distance(two, 10)
    assert np.allclose(density, 1.0, atol=1e-6)


def test_name_clusters_selects_distinctive_tfidf_terms() -> None:
    naming = name_clusters(
        {
            0: ["lighthouse night", "lighthouse coast"],
            1: ["portrait person", "portrait studio"],
        }
    )
    assert naming[0][1][0] == "lighthouse"
    assert naming[1][1][0] == "portrait"
    assert naming[0][0].startswith("lighthouse")


def test_name_clusters_falls_back_to_group_label_without_prompts() -> None:
    naming = name_clusters({4: [], 5: ["   "]})
    assert naming[4] == ("Group 4", [])
    assert naming[5] == ("Group 5", [])


def test_tokenize_filters_stopwords() -> None:
    from embedding_service.map import _tokenize

    assert _tokenize("the lighthouse at night") == ["lighthouse", "night"]


def test_refit_keeps_noise_and_returns_contract_shape(tmp_path: Path) -> None:
    embeddings, prompts = _clustered_embeddings()
    engine = _build_engine(FakeStore(embeddings, prompts), tmp_path)

    response = engine.fit(
        model_key=TEST_MODEL_KEY, mode="refit", params=_refit_params(), new_images=[]
    )

    assert isinstance(response, MapFitResponse)
    assert response.mode == "refit"
    assert response.model_key == TEST_MODEL_KEY
    assert response.fitted_at
    assert len(response.points) == 13
    for point in response.points:
        assert isinstance(point.x, float) and isinstance(point.y, float)
        assert isinstance(point.density, float)
        assert point.image_id
        assert point.is_noise == (point.cluster_id == NOISE_CLUSTER_ID)

    noise_points = [point for point in response.points if point.is_noise]
    assert len(noise_points) == 1
    assert noise_points[0].image_id == "noise"
    assert noise_points[0].cluster_id == NOISE_CLUSTER_ID

    labels = {cluster.cluster_id: cluster.label for cluster in response.clusters}
    assert labels[0].startswith("lighthouse")
    assert labels[1].startswith("portrait")
    assert labels[NOISE_CLUSTER_ID] == "Noise"

    assert response.meta.point_count == 13
    assert response.meta.cluster_count == 2
    assert response.meta.noise_count == 1
    assert response.meta.params["cluster_dim"] == 2

    # Refit persists a fitted model for place.
    assert (tmp_path / "umap" / f"{TEST_MODEL_KEY}.pkl").exists()


def test_refit_without_embeddings_raises_clear_400(tmp_path: Path) -> None:
    engine = _build_engine(FakeStore({}), tmp_path)
    with pytest.raises(MapFitError) as error:
        engine.fit(model_key=TEST_MODEL_KEY, mode="refit", params=_refit_params(), new_images=[])
    assert error.value.status == 400


def test_place_before_fit_raises_409(tmp_path: Path) -> None:
    engine = _build_engine(FakeStore({}), tmp_path)
    with pytest.raises(MapNotFittedError) as error:
        engine.fit(
            model_key=TEST_MODEL_KEY,
            mode="place",
            params=_refit_params(),
            new_images=[("new", np.zeros(4, dtype=np.float32))],
        )
    assert error.value.status == 409


def test_place_returns_only_new_points_and_updates_clusters(tmp_path: Path) -> None:
    embeddings, prompts = _clustered_embeddings()
    store = FakeStore(embeddings, prompts)
    engine = _build_engine(store, tmp_path)

    engine.fit(model_key=TEST_MODEL_KEY, mode="refit", params=_refit_params(), new_images=[])

    # A vector near blob A joins cluster 0.
    store._embeddings["new-a"] = np.array([0.03, 0.03, 0.5, 0.0], dtype=np.float32)
    response = engine.fit(
        model_key=TEST_MODEL_KEY,
        mode="place",
        params=_refit_params(),
        new_images=[("new-a", np.array([0.03, 0.03, 0.5, 0.0], dtype=np.float32))],
    )

    assert response.mode == "place"
    assert [point.image_id for point in response.points] == ["new-a"]
    assert response.points[0].cluster_id == 0
    assert response.points[0].is_noise is False
    # Density is measured against the full stored set (13 stored + 1 new).
    assert response.points[0].density >= 0.0

    sizes = {cluster.cluster_id: cluster.size for cluster in response.clusters}
    assert sizes[0] == 7  # six refit members + the placed point
    assert sizes[1] == 6
    assert sizes[NOISE_CLUSTER_ID] == 1
    assert response.meta.point_count == 14
    assert response.meta.cluster_count == 2
    assert response.meta.noise_count == 1


def test_place_density_uses_full_stored_set_without_self_match(tmp_path: Path) -> None:
    embeddings, prompts = _clustered_embeddings()
    store = FakeStore(embeddings, prompts)
    engine = _build_engine(store, tmp_path)
    params = _refit_params()
    engine.fit(model_key=TEST_MODEL_KEY, mode="refit", params=params, new_images=[])

    # A new image whose vector is identical to an existing stored one: the
    # nearest-neighbour distance is 0, proving the point is excluded from its own
    # neighbour set even though it is also a row of the stored matrix.
    duplicate = np.array([0.1, 0.0, 0.01, 0.0], dtype=np.float32)
    store._embeddings["new-copy"] = duplicate.copy()
    response = engine.fit(
        model_key=TEST_MODEL_KEY,
        mode="place",
        params=MapFitParams(cluster_dim=2, min_cluster_size=3, density_k=1),
        new_images=[("new-copy", duplicate.copy())],
    )

    assert [point.image_id for point in response.points] == ["new-copy"]
    assert response.points[0].density == pytest.approx(0.0, abs=1e-5)


def test_place_rejects_dim_mismatch(tmp_path: Path) -> None:
    embeddings, prompts = _clustered_embeddings()
    engine = _build_engine(FakeStore(embeddings, prompts), tmp_path)
    engine.fit(model_key=TEST_MODEL_KEY, mode="refit", params=_refit_params(), new_images=[])

    with pytest.raises(MapFitError) as error:
        engine.fit(
            model_key=TEST_MODEL_KEY,
            mode="place",
            params=_refit_params(),
            new_images=[("new", np.zeros(7, dtype=np.float32))],
        )
    assert error.value.status == 400


def test_refit_with_real_umap_produces_finite_2d_coordinates(tmp_path: Path) -> None:
    rng = np.random.default_rng(7)
    embeddings: dict[str, np.ndarray] = {}
    for index in range(15):
        embeddings[f"a{index}"] = rng.normal(loc=0.0, scale=0.05, size=8).astype(np.float32)
    for index in range(15):
        embeddings[f"b{index}"] = rng.normal(loc=0.5, scale=0.05, size=8).astype(np.float32)

    engine = MapEngine(
        store=FakeStore(embeddings),
        projector_factory=CosineUmapProjector,
        cache_dir=tmp_path,
    )
    response = engine.fit(
        model_key=TEST_MODEL_KEY,
        mode="refit",
        params=MapFitParams(cluster_dim=4, min_cluster_size=3, density_k=5),
        new_images=[],
    )

    assert len(response.points) == 30
    for point in response.points:
        assert np.isfinite(point.x) and np.isfinite(point.y)
        assert np.isfinite(point.density)
    assert response.meta.point_count == 30
    assert (tmp_path / "umap" / f"{TEST_MODEL_KEY}.pkl").exists()


# -- endpoint --------------------------------------------------------------


def test_map_fit_requires_auth() -> None:
    response = client.post(
        "/map/fit",
        json={"model_key": TEST_MODEL_KEY, "mode": "refit"},
    )
    assert response.status_code == 401


def test_map_fit_rejects_garbage_model_key() -> None:
    response = client.post(
        "/map/fit",
        headers=_auth_headers(),
        json={"model_key": "not-a-model", "mode": "refit"},
    )
    assert response.status_code == 400
    assert "model_key" in response.json()["detail"].lower()


def test_map_fit_returns_engine_response(monkeypatch: pytest.MonkeyPatch) -> None:
    class StubEngine:
        def fit(self, *, model_key, mode, params, new_images):
            return MapFitResponse(
                model_key=model_key,
                mode=mode,
                fitted_at="2024-01-01T00:00:00+00:00",
                points=[],
                clusters=[],
                meta={"point_count": 0, "cluster_count": 0, "noise_count": 0, "params": {}},
            )

    monkeypatch.setattr("embedding_service.main.get_map_engine", lambda: StubEngine())
    response = client.post(
        "/map/fit",
        headers=_auth_headers(),
        json={"model_key": TEST_MODEL_KEY, "mode": "refit"},
    )

    assert response.status_code == 200
    assert response.json()["mode"] == "refit"


def test_map_fit_maps_not_fitted_to_409(monkeypatch: pytest.MonkeyPatch) -> None:
    class StubEngine:
        def fit(self, *, model_key, mode, params, new_images):
            raise MapNotFittedError("no fitted map")

    monkeypatch.setattr("embedding_service.main.get_map_engine", lambda: StubEngine())
    response = client.post(
        "/map/fit",
        headers=_auth_headers(),
        json={"model_key": TEST_MODEL_KEY, "mode": "place"},
    )

    assert response.status_code == 409


def test_settings_include_images_collection_default() -> None:
    settings = get_settings()
    assert settings.images_collection == "testimages"


def test_positive_prompt_text_accepts_array_and_string() -> None:
    from embedding_service.map import _positive_prompt_text

    assert _positive_prompt_text(["lighthouse", "night"]) == "lighthouse, night"
    assert _positive_prompt_text("  a lighthouse  ") == "a lighthouse"
    assert _positive_prompt_text(["a", 1, None, "b"]) == "a, b"
    assert _positive_prompt_text(None) == ""
    assert _positive_prompt_text({"unexpected": True}) == ""


def test_mongo_map_store_reads_array_prompts() -> None:
    """Regression: `embPrompt.positive` is stored as string[], not str."""
    from bson import ObjectId

    from embedding_service.map import MongoMapStore

    class FakeCollection:
        def __init__(self, documents):
            self._documents = documents

        def find(self, query, projection):
            wanted = {str(value) for value in query["_id"]["$in"]}
            return [doc for doc in self._documents if str(doc["_id"]) in wanted]

    image_id = ObjectId()
    store = object.__new__(MongoMapStore)
    store._images = FakeCollection(
        [{"_id": image_id, "embPrompt": {"positive": ["lighthouse", "night"]}}]
    )

    prompts = store.load_prompts([str(image_id)])
    assert prompts == {str(image_id): "lighthouse, night"}
