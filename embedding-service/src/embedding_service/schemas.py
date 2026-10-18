from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field


class HealthModelInfo(BaseModel):
    model_key: str
    dim: int
    modalities: list[str]


class HealthResponse(BaseModel):
    ok: bool = True
    models: list[HealthModelInfo]


class ImageInput(BaseModel):
    id: str
    data_b64: str


class EmbedImagesRequest(BaseModel):
    model_key: str
    images: list[ImageInput] = Field(default_factory=list)


class EmbedTextsRequest(BaseModel):
    model_key: str
    task: Literal["search", "clustering", "similarity", "document"]
    texts: list[str] = Field(default_factory=list)


class EmbedResponse(BaseModel):
    model_key: str
    dim: int
    count: int
    vectors_fp16_b64: list[str]


class MapFitParams(BaseModel):
    n_neighbors: int = 15
    min_dist: float = 0.1
    cluster_dim: int = 8
    min_cluster_size: int = 15
    density_k: int = 10
    seed: int = 42


class MapFitImageInput(BaseModel):
    id: str
    vector_fp16_b64: str


class MapFitRequest(BaseModel):
    model_key: str
    mode: Literal["refit", "place"]
    params: MapFitParams = Field(default_factory=MapFitParams)
    new_images: list[MapFitImageInput] = Field(default_factory=list)


class MapPoint(BaseModel):
    image_id: str
    x: float
    y: float
    cluster_id: int
    density: float
    is_noise: bool


class MapCluster(BaseModel):
    cluster_id: int
    label: str
    terms: list[str]
    size: int
    centroid: list[float]
    cover_image_ids: list[str]


class MapFitMeta(BaseModel):
    point_count: int
    cluster_count: int
    noise_count: int
    params: dict[str, int | float]


class MapFitResponse(BaseModel):
    model_key: str
    mode: Literal["refit", "place"]
    fitted_at: str
    points: list[MapPoint]
    clusters: list[MapCluster]
    meta: MapFitMeta
