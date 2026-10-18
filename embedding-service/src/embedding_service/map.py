"""Per-model 2D map: UMAP display, UMAP cluster space, HDBSCAN, density, naming.

Python never writes to Mongo. The only state it keeps across calls is the
fitted-model pickle under ``EMBEDDING_CACHE_DIR/umap/{model_key}.pkl`` (the UMAP
reducers plus the cluster descriptors), which ``mode: "place"`` needs to project
new vectors without a refit.

The projector and the store are injected so tests can run hermetically: a fake
projector replaces UMAP and a fake store replaces the Mongo reads.
"""

from __future__ import annotations

import math
import pickle
import re
from collections import Counter
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Protocol, Sequence

import numpy as np

from embedding_service.schemas import (
    MapCluster,
    MapFitMeta,
    MapFitParams,
    MapFitResponse,
    MapPoint,
)
from embedding_service.vectors import l2_normalize

NOISE_CLUSTER_ID = -1
NOISE_LABEL = "Noise"
COVER_IMAGE_LIMIT = 4
LABEL_TERM_LIMIT = 3
MIN_REFIT_POINTS = 3

# Keep each cosine-similarity block near 16 MB (4 bytes * 4M floats) so the full
# n x n product is never materialised. At the POC design point of 50k rows a full
# matrix would be 50k * 50k * 4 bytes = 10 GB; chunking the query rows bounds it.
DENSITY_BLOCK_FLOATS = 4_000_000

TOKEN_PATTERN = re.compile(r"[a-z0-9]+")
MIN_TOKEN_LENGTH = 2

# Function words add no signal to a cluster label. Kept intentionally small;
# domain words ("masterpiece", "hdr", ...) are left in because they can be
# genuinely distinctive across a diffusion library.
STOPWORDS = frozenset(
    {
        "the", "a", "an", "and", "or", "of", "to", "in", "on", "with",
        "for", "at", "by", "from", "as", "is", "are", "was", "were", "be",
        "been", "being", "it", "its", "this", "that", "these", "those", "her",
        "his", "she", "he", "they", "them", "their", "there", "here", "has",
        "have", "had", "but", "not", "no", "very", "into", "over", "under",
    }
)


class MapFitError(Exception):
    """A caller/data error; the endpoint maps this to HTTP 400."""

    status = 400


class MapNotFittedError(MapFitError):
    """No fitted model exists for the model_key; the endpoint maps this to 409."""

    status = 409


class UmapProjector(Protocol):
    def fit_transform(self, vectors: np.ndarray) -> np.ndarray: ...

    def transform(self, vectors: np.ndarray) -> np.ndarray: ...


ProjectorFactory = Callable[[int, MapFitParams], UmapProjector]


class CosineUmapProjector:
    """UMAP with cosine metric. Picklable, so a fitted instance can be cached."""

    def __init__(self, n_components: int, params: MapFitParams) -> None:
        self.n_components = n_components
        self.n_neighbors = params.n_neighbors
        self.min_dist = params.min_dist
        self.seed = params.seed
        self._reducer = None

    def fit_transform(self, vectors: np.ndarray) -> np.ndarray:
        import umap

        count = vectors.shape[0]
        # UMAP requires 2 <= n_neighbors <= n - 1; clamp so small libraries fit.
        n_neighbors = max(2, min(self.n_neighbors, count - 1))
        reducer = umap.UMAP(
            n_components=self.n_components,
            n_neighbors=n_neighbors,
            min_dist=self.min_dist,
            metric="cosine",
            random_state=self.seed,
        )
        self._reducer = reducer
        return np.asarray(reducer.fit_transform(vectors), dtype=np.float32)

    def transform(self, vectors: np.ndarray) -> np.ndarray:
        if self._reducer is None:
            raise MapNotFittedError(
                f"Projector with {self.n_components} components has not been fitted"
            )
        return np.asarray(self._reducer.transform(vectors), dtype=np.float32)


def _positive_prompt_text(value: object) -> str:
    """Coerce an `embPrompt.positive` field to text.

    The app stores it as a `string[]`, but older/other writers may store a plain
    string; accept both so cluster naming works either way.
    """
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, (list, tuple)):
        return ", ".join(str(part) for part in value if isinstance(part, str)).strip()
    return ""


class MapStore(Protocol):
    def load_embeddings(self, model_key: str) -> list[tuple[str, np.ndarray]]: ...

    def load_prompts(self, image_ids: Sequence[str]) -> dict[str, str]: ...


class MongoMapStore:
    """Read-only Mongo access for the map fit."""

    def __init__(
        self,
        *,
        uri: str,
        db_name: str,
        embeddings_collection: str,
        images_collection: str,
    ) -> None:
        from pymongo import MongoClient

        client = MongoClient(uri)
        database = client[db_name]
        self._embeddings = database[embeddings_collection]
        self._images = database[images_collection]

    def load_embeddings(self, model_key: str) -> list[tuple[str, np.ndarray]]:
        cursor = self._embeddings.find(
            {"modelKey": model_key}, {"imageId": 1, "vector": 1}
        )
        records: list[tuple[str, np.ndarray]] = []
        for document in cursor:
            raw = bytes(document["vector"])
            vector = np.frombuffer(raw, dtype="<f2").astype(np.float32)
            records.append((str(document["imageId"]), vector))
        return records

    def load_prompts(self, image_ids: Sequence[str]) -> dict[str, str]:
        from bson import ObjectId

        if not image_ids:
            return {}

        object_ids: list[ObjectId] = []
        string_ids: list[str] = []
        canonical: dict[str, str] = {}
        for image_id in image_ids:
            try:
                object_id = ObjectId(image_id)
            except Exception:
                string_ids.append(image_id)
                canonical[image_id] = image_id
                continue
            object_ids.append(object_id)
            canonical[str(object_id)] = image_id

        prompts: dict[str, str] = {}
        cursor = self._images.find(
            {"_id": {"$in": [*object_ids, *string_ids]}},
            {"embPrompt.positive": 1},
        )
        for document in cursor:
            key = str(document.get("_id"))
            source_id = canonical.get(key, key)
            prompt = _positive_prompt_text(
                (document.get("embPrompt") or {}).get("positive")
            )
            if prompt:
                prompts[source_id] = prompt
        return prompts


def mean_cosine_distance(
    matrix: np.ndarray,
    k: int,
    row_indices: Sequence[int] | None = None,
    *,
    block_floats: int = DENSITY_BLOCK_FLOATS,
) -> np.ndarray:
    """Mean cosine distance (1 - similarity) to the k nearest other rows.

    Density is measured in the full embedding space (the whole matrix). The
    n x n product is never materialised: query rows are processed in blocks sized
    so each ``block x n`` similarity tile stays near ``block_floats`` floats.
    Results align with ``row_indices`` (all rows when omitted).
    """
    count = matrix.shape[0]
    indices = (
        np.arange(count, dtype=np.int64)
        if row_indices is None
        else np.asarray(row_indices, dtype=np.int64)
    )
    output = np.zeros(indices.shape[0], dtype=np.float32)
    if count == 0 or indices.shape[0] == 0 or k <= 0:
        return output

    normalized = l2_normalize(np.asarray(matrix, dtype=np.float32))
    neighbors = min(k, count - 1)
    if neighbors <= 0:
        return output

    block_rows = max(1, block_floats // max(count, 1))
    for start in range(0, indices.shape[0], block_rows):
        selected = indices[start : start + block_rows]
        block = normalized[selected]
        similarities = block @ normalized.T  # (block, count)
        # Exclude self-matches (selected rows are a subset of the matrix rows).
        similarities[np.arange(selected.shape[0]), selected] = -np.inf
        top_rows = np.argpartition(-similarities, neighbors - 1, axis=1)[:, :neighbors]
        top_similarities = np.take_along_axis(similarities, top_rows, axis=1)
        output[start : start + selected.shape[0]] = (1.0 - top_similarities).mean(axis=1)
    return output


def _tokenize(text: str) -> list[str]:
    return [
        token
        for token in TOKEN_PATTERN.findall(text.lower())
        if len(token) >= MIN_TOKEN_LENGTH and token not in STOPWORDS
    ]


def name_clusters(
    prompts_by_cluster: dict[int, list[str]],
) -> dict[int, tuple[str, list[str]]]:
    """Deterministic TF-IDF cluster labels over the members' prompts.

    Each cluster is one document (concatenated prompts); a term's score is its
    within-cluster frequency times an inverse document frequency across clusters.
    Ties break alphabetically so repeated runs are identical. A cluster with no
    usable terms falls back to ``Group {id}``.
    """
    documents = {
        cluster_id: _tokenize(" ".join(prompts))
        for cluster_id, prompts in prompts_by_cluster.items()
    }
    document_frequency: Counter[str] = Counter()
    for tokens in documents.values():
        document_frequency.update(set(tokens))
    document_count = len(documents)

    naming: dict[int, tuple[str, list[str]]] = {}
    for cluster_id, tokens in documents.items():
        if not tokens:
            naming[cluster_id] = (f"Group {cluster_id}", [])
            continue
        term_frequency = Counter(tokens)
        total = len(tokens)
        scores = {
            term: (frequency / total)
            * (math.log((1 + document_count) / (1 + document_frequency[term])) + 1.0)
            for term, frequency in term_frequency.items()
        }
        ranked = sorted(scores.items(), key=lambda item: (-item[1], item[0]))
        terms = [term for term, _score in ranked[:LABEL_TERM_LIMIT]]
        naming[cluster_id] = (" ".join(terms), terms)
    return naming


def _to_matrix(records: Sequence[tuple[str, np.ndarray]]) -> tuple[list[str], np.ndarray]:
    if not records:
        return [], np.zeros((0, 0), dtype=np.float32)

    dims = {len(vector) for _image_id, vector in records}
    if len(dims) != 1:
        raise MapFitError("Stored embeddings for this model have inconsistent dimensions")

    ids = [image_id for image_id, _vector in records]
    matrix = np.vstack([np.asarray(vector, dtype=np.float32) for _image_id, vector in records])
    if not np.isfinite(matrix).all():
        raise MapFitError("Stored embeddings contain non-finite values")
    return ids, matrix


def _new_matrix(new_images: Sequence[tuple[str, np.ndarray]], dim: int) -> np.ndarray:
    if not new_images:
        return np.zeros((0, dim), dtype=np.float32)

    vectors = [np.asarray(vector, dtype=np.float32) for _image_id, vector in new_images]
    for vector in vectors:
        if vector.shape[0] != dim:
            raise MapFitError(
                f"New vector dim {vector.shape[0]} does not match fitted dim {dim}"
            )
    matrix = np.vstack(vectors)
    if not np.isfinite(matrix).all():
        raise MapFitError("New embedding vectors contain non-finite values")
    return matrix


def _as_coords(coords: np.ndarray, expected_rows: int, expected_cols: int) -> np.ndarray:
    array = np.asarray(coords, dtype=np.float32)
    if array.shape != (expected_rows, expected_cols):
        raise MapFitError(
            f"Projector returned shape {array.shape}, expected {(expected_rows, expected_cols)}"
        )
    return array


def _run_hdbscan(coords: np.ndarray, min_cluster_size: int) -> np.ndarray:
    from sklearn.cluster import HDBSCAN

    count = coords.shape[0]
    effective = max(2, min(min_cluster_size, count))
    labels = HDBSCAN(
        min_cluster_size=effective,
        metric="euclidean",
        copy=True,
    ).fit_predict(coords)
    return np.asarray(labels, dtype=np.int64)


def _cover_image_ids(
    member_ids: Sequence[str],
    member_vectors: np.ndarray,
    limit: int = COVER_IMAGE_LIMIT,
) -> list[str]:
    if len(member_ids) == 0:
        return []
    centroid = l2_normalize(member_vectors.mean(axis=0))
    scores = l2_normalize(member_vectors) @ centroid
    order = sorted(range(len(member_ids)), key=lambda index: (-float(scores[index]), member_ids[index]))
    return [member_ids[index] for index in order[:limit]]


@dataclass(frozen=True)
class _ClusterStats:
    cluster_id: int
    label: str
    terms: list[str]
    size: int
    centroid_8d: np.ndarray
    cover_image_ids: list[str]


class MapEngine:
    def __init__(
        self,
        *,
        store: MapStore,
        projector_factory: ProjectorFactory,
        cache_dir: Path,
    ) -> None:
        self._store = store
        self._projector_factory = projector_factory
        self._cache_dir = Path(cache_dir)

    def fit(
        self,
        *,
        model_key: str,
        mode: str,
        params: MapFitParams,
        new_images: Sequence[tuple[str, np.ndarray]],
    ) -> MapFitResponse:
        if mode == "refit":
            return self._refit(model_key, params)
        if mode == "place":
            return self._place(model_key, params, new_images)
        raise MapFitError(f"Unsupported mode: {mode}")

    # -- refit ---------------------------------------------------------------

    def _refit(self, model_key: str, params: MapFitParams) -> MapFitResponse:
        ids, vectors = _to_matrix(self._store.load_embeddings(model_key))
        count = len(ids)
        if count < MIN_REFIT_POINTS:
            raise MapFitError(
                f"At least {MIN_REFIT_POINTS} embeddings are required to fit a map for {model_key}"
            )

        dim = vectors.shape[1]
        cluster_dim = max(1, params.cluster_dim)

        display_projector = self._projector_factory(2, params)
        coords_2d = _as_coords(display_projector.fit_transform(vectors), count, 2)

        cluster_projector = self._projector_factory(cluster_dim, params)
        cluster_coords = _as_coords(
            cluster_projector.fit_transform(vectors), count, cluster_dim
        )

        labels = _run_hdbscan(cluster_coords, params.min_cluster_size)
        density = mean_cosine_distance(vectors, params.density_k)
        prompts = self._store.load_prompts(ids)

        cluster_ids = sorted({int(label) for label in labels if int(label) != NOISE_CLUSTER_ID})
        prompts_by_cluster = {
            cluster_id: [
                prompts[ids[index]]
                for index in range(count)
                if int(labels[index]) == cluster_id and ids[index] in prompts
            ]
            for cluster_id in cluster_ids
        }
        naming = name_clusters(prompts_by_cluster)

        stats = self._build_stats(ids, vectors, cluster_coords, labels, cluster_ids, naming)
        noise_count = int(np.count_nonzero(labels == NOISE_CLUSTER_ID))

        points = [
            MapPoint(
                image_id=ids[index],
                x=float(coords_2d[index, 0]),
                y=float(coords_2d[index, 1]),
                cluster_id=int(labels[index]),
                density=float(density[index]),
                is_noise=bool(int(labels[index]) == NOISE_CLUSTER_ID),
            )
            for index in range(count)
        ]
        clusters = self._to_cluster_models(stats, cluster_ids)

        fitted_at = datetime.now(timezone.utc).isoformat()
        self._save_model(
            model_key,
            {
                "display": display_projector,
                "cluster": cluster_projector,
                "dim": dim,
                "cluster_dim": cluster_dim,
                "params": params.model_dump(),
                "cluster_ids": cluster_ids,
                "centroids_8d": (
                    np.vstack([stats[cluster_id].centroid_8d for cluster_id in cluster_ids])
                    if cluster_ids
                    else np.zeros((0, cluster_dim), dtype=np.float32)
                ),
                "labels": {cluster_id: stats[cluster_id].label for cluster_id in cluster_ids},
                "terms": {cluster_id: stats[cluster_id].terms for cluster_id in cluster_ids},
                "sizes": {stat.cluster_id: stat.size for stat in stats.values()},
                "cover_image_ids": {
                    cluster_id: stats[cluster_id].cover_image_ids for cluster_id in cluster_ids
                },
                "noise_centroid": (
                    [float(value) for value in stats[NOISE_CLUSTER_ID].centroid_8d]
                    if NOISE_CLUSTER_ID in stats
                    else []
                ),
                "noise_cover_image_ids": (
                    stats[NOISE_CLUSTER_ID].cover_image_ids if NOISE_CLUSTER_ID in stats else []
                ),
                "point_count": count,
                "noise_count": noise_count,
                "fitted_at": fitted_at,
            },
        )

        return MapFitResponse(
            model_key=model_key,
            mode="refit",
            fitted_at=fitted_at,
            points=points,
            clusters=clusters,
            meta=MapFitMeta(
                point_count=count,
                cluster_count=len(cluster_ids),
                noise_count=noise_count,
                params=params.model_dump(),
            ),
        )

    def _build_stats(
        self,
        ids: list[str],
        vectors: np.ndarray,
        cluster_coords: np.ndarray,
        labels: np.ndarray,
        cluster_ids: list[int],
        naming: dict[int, tuple[str, list[str]]],
    ) -> dict[int, _ClusterStats]:
        stats: dict[int, _ClusterStats] = {}
        for cluster_id in cluster_ids:
            member_indices = [index for index in range(len(ids)) if int(labels[index]) == cluster_id]
            member_ids = [ids[index] for index in member_indices]
            member_vectors = vectors[member_indices]
            label, terms = naming.get(cluster_id, (f"Group {cluster_id}", []))
            stats[cluster_id] = _ClusterStats(
                cluster_id=cluster_id,
                label=label,
                terms=terms,
                size=len(member_ids),
                centroid_8d=cluster_coords[member_indices].mean(axis=0),
                cover_image_ids=_cover_image_ids(member_ids, member_vectors),
            )

        noise_indices = [index for index in range(len(ids)) if int(labels[index]) == NOISE_CLUSTER_ID]
        if noise_indices:
            stats[NOISE_CLUSTER_ID] = _ClusterStats(
                cluster_id=NOISE_CLUSTER_ID,
                label=NOISE_LABEL,
                terms=[],
                size=len(noise_indices),
                centroid_8d=cluster_coords[noise_indices].mean(axis=0),
                cover_image_ids=_cover_image_ids(
                    [ids[index] for index in noise_indices],
                    vectors[noise_indices],
                ),
            )
        return stats

    @staticmethod
    def _to_cluster_models(
        stats: dict[int, _ClusterStats],
        cluster_ids: list[int],
    ) -> list[MapCluster]:
        clusters = [
            MapCluster(
                cluster_id=cluster_id,
                label=stats[cluster_id].label,
                terms=stats[cluster_id].terms,
                size=stats[cluster_id].size,
                centroid=[float(value) for value in stats[cluster_id].centroid_8d],
                cover_image_ids=stats[cluster_id].cover_image_ids,
            )
            for cluster_id in cluster_ids
        ]
        if NOISE_CLUSTER_ID in stats:
            noise = stats[NOISE_CLUSTER_ID]
            clusters.append(
                MapCluster(
                    cluster_id=NOISE_CLUSTER_ID,
                    label=NOISE_LABEL,
                    terms=[],
                    size=noise.size,
                    centroid=[float(value) for value in noise.centroid_8d],
                    cover_image_ids=noise.cover_image_ids,
                )
            )
        return clusters

    # -- place ---------------------------------------------------------------

    def _place(
        self,
        model_key: str,
        params: MapFitParams,
        new_images: Sequence[tuple[str, np.ndarray]],
    ) -> MapFitResponse:
        payload = self._load_model(model_key)
        dim = int(payload["dim"])
        matrix = _new_matrix(new_images, dim)
        new_ids = [image_id for image_id, _vector in new_images]
        new_count = len(new_ids)

        cluster_ids = [int(value) for value in payload["cluster_ids"]]
        if new_count == 0:
            assigned = np.zeros(0, dtype=np.int64)
            coords_2d = np.zeros((0, 2), dtype=np.float32)
            density = np.zeros(0, dtype=np.float32)
        else:
            coords_2d = _as_coords(payload["display"].transform(matrix), new_count, 2)
            cluster_coords = _as_coords(
                payload["cluster"].transform(matrix), new_count, int(payload["cluster_dim"])
            )
            assigned = _assign_clusters(cluster_coords, payload["centroids_8d"], cluster_ids)
            density = self._placement_density(model_key, new_ids, matrix, params.density_k)

        points = [
            MapPoint(
                image_id=new_ids[index],
                x=float(coords_2d[index, 0]),
                y=float(coords_2d[index, 1]),
                cluster_id=int(assigned[index]),
                density=float(density[index]),
                is_noise=bool(int(assigned[index]) == NOISE_CLUSTER_ID),
            )
            for index in range(new_count)
        ]

        batch_counts = Counter(int(value) for value in assigned)
        persisted_sizes = {int(key): int(value) for key, value in payload["sizes"].items()}
        clusters: list[MapCluster] = []
        for position, cluster_id in enumerate(cluster_ids):
            clusters.append(
                MapCluster(
                    cluster_id=cluster_id,
                    label=payload["labels"].get(cluster_id, f"Group {cluster_id}"),
                    terms=list(payload["terms"].get(cluster_id, [])),
                    size=persisted_sizes.get(cluster_id, 0) + batch_counts.get(cluster_id, 0),
                    centroid=[float(value) for value in payload["centroids_8d"][position]],
                    cover_image_ids=list(payload["cover_image_ids"].get(cluster_id, [])),
                )
            )
        noise_size = persisted_sizes.get(NOISE_CLUSTER_ID, 0) + batch_counts.get(NOISE_CLUSTER_ID, 0)
        if noise_size > 0:
            clusters.append(
                MapCluster(
                    cluster_id=NOISE_CLUSTER_ID,
                    label=NOISE_LABEL,
                    terms=[],
                    size=noise_size,
                    centroid=list(payload.get("noise_centroid", [])),
                    cover_image_ids=list(payload.get("noise_cover_image_ids", [])),
                )
            )

        return MapFitResponse(
            model_key=model_key,
            mode="place",
            fitted_at=payload["fitted_at"],
            points=points,
            clusters=clusters,
            meta=MapFitMeta(
                point_count=int(payload["point_count"]) + new_count,
                cluster_count=len(cluster_ids),
                noise_count=int(payload["noise_count"]) + batch_counts.get(NOISE_CLUSTER_ID, 0),
                params=params.model_dump(),
            ),
        )

    def _placement_density(
        self,
        model_key: str,
        new_ids: Sequence[str],
        matrix: np.ndarray,
        k: int,
    ) -> np.ndarray:
        """Density for the new points measured against the full stored set.

        The new images are already persisted in the embeddings collection (Node
        sends only vectors that exist there), so they are usually rows of the
        stored matrix already. We locate each new point's row by id and measure
        against the whole set, excluding the point itself. Vectors missing from
        the stored set are appended once so the measurement stays complete.
        """
        stored_ids, stored_matrix = _to_matrix(self._store.load_embeddings(model_key))
        index_by_id = {image_id: index for index, image_id in enumerate(stored_ids)}
        appended = [index for index, image_id in enumerate(new_ids) if image_id not in index_by_id]

        if stored_matrix.shape[0] == 0 and not appended:
            return np.zeros(len(new_ids), dtype=np.float32)

        full = (
            np.vstack([stored_matrix, matrix[appended]]) if appended else stored_matrix
        )
        appended_row = {source_index: len(stored_ids) + offset for offset, source_index in enumerate(appended)}
        row_indices = [
            index_by_id[image_id] if image_id in index_by_id else appended_row[index]
            for index, image_id in enumerate(new_ids)
        ]
        return mean_cosine_distance(full, k, row_indices=row_indices)

    # -- cache ---------------------------------------------------------------

    def _cache_path(self, model_key: str) -> Path:
        return self._cache_dir / "umap" / f"{model_key}.pkl"

    def _save_model(self, model_key: str, payload: dict) -> None:
        path = self._cache_path(model_key)
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(path.suffix + ".tmp")
        with temporary.open("wb") as handle:
            pickle.dump(payload, handle)
        temporary.replace(path)

    def _load_model(self, model_key: str) -> dict:
        path = self._cache_path(model_key)
        if not path.exists():
            raise MapNotFittedError(
                f"No fitted map for {model_key}; run a refit before placing images"
            )
        try:
            with path.open("rb") as handle:
                return pickle.load(handle)
        except (OSError, pickle.UnpicklingError, EOFError) as error:
            raise MapFitError(f"Unable to load the fitted map for {model_key}") from error


def _assign_clusters(
    cluster_coords: np.ndarray,
    centroids_8d: np.ndarray,
    cluster_ids: Sequence[int],
) -> np.ndarray:
    count = cluster_coords.shape[0]
    centroids = np.asarray(centroids_8d, dtype=np.float32)
    if len(cluster_ids) == 0 or centroids.shape[0] == 0:
        return np.full(count, NOISE_CLUSTER_ID, dtype=np.int64)
    diff = cluster_coords[:, None, :] - centroids[None, :, :]
    distances = np.sqrt((diff * diff).sum(axis=2))
    nearest = np.argmin(distances, axis=1)
    return np.asarray(cluster_ids)[nearest].astype(np.int64)
