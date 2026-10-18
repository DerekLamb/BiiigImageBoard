from __future__ import annotations

import base64
import binascii
from functools import lru_cache

from fastapi import Depends, FastAPI, Header, HTTPException, status

from embedding_service.config import get_settings
from embedding_service.map import (
    CosineUmapProjector,
    MapEngine,
    MapFitError,
    MongoMapStore,
)
from embedding_service.registry import get_model_registry
from embedding_service.schemas import (
    EmbedImagesRequest,
    EmbedResponse,
    EmbedTextsRequest,
    HealthModelInfo,
    HealthResponse,
    MapFitRequest,
    MapFitResponse,
)
from embedding_service.vectors import (
    NonFiniteVectorError,
    decode_fp16_base64,
    encode_vectors_fp16_base64,
)


async def require_internal_token(
    x_internal_token: str | None = Header(default=None, alias="X-Internal-Token"),
) -> None:
    settings = get_settings()
    if x_internal_token != settings.internal_token:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Unauthorized")


app = FastAPI(title="BiiigImageBoard Embedding Service")


@app.get("/health", response_model=HealthResponse, dependencies=[Depends(require_internal_token)])
def health() -> HealthResponse:
    registry = get_model_registry()
    models = [
        HealthModelInfo(
            model_key=descriptor.model_key,
            dim=descriptor.dim,
            modalities=list(descriptor.modalities),
        )
        for descriptor in registry.list_models()
    ]
    return HealthResponse(ok=True, models=models)


@app.post("/embed/texts", response_model=EmbedResponse, dependencies=[Depends(require_internal_token)])
def embed_texts(request: EmbedTextsRequest) -> EmbedResponse:
    try:
        registry = get_model_registry()
        model = registry.get_model(request.model_key)
        vectors = model.embed_texts(request.texts, task=request.task)
        return EmbedResponse(
            model_key=request.model_key,
            dim=model.dim,
            count=len(request.texts),
            vectors_fp16_b64=encode_vectors_fp16_base64(vectors),
        )
    except KeyError as error:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=error.args[0] if error.args else str(error),
        ) from error
    except NonFiniteVectorError as error:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(error)) from error
    except RuntimeError as error:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(error)) from error


@app.post("/embed/images", response_model=EmbedResponse, dependencies=[Depends(require_internal_token)])
def embed_images(request: EmbedImagesRequest) -> EmbedResponse:
    try:
        registry = get_model_registry()
        model = registry.get_model(request.model_key)
        image_bytes = [_decode_base64_image(image.data_b64) for image in request.images]
        vectors = model.embed_images(image_bytes)
        return EmbedResponse(
            model_key=request.model_key,
            dim=model.dim,
            count=len(request.images),
            vectors_fp16_b64=encode_vectors_fp16_base64(vectors),
        )
    except KeyError as error:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=error.args[0] if error.args else str(error),
        ) from error
    except ValueError as error:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(error)) from error
    except NonFiniteVectorError as error:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(error)) from error
    except RuntimeError as error:
        raise HTTPException(status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(error)) from error


@lru_cache(maxsize=1)
def get_map_engine() -> MapEngine:
    settings = get_settings()
    if not settings.mongodb_uri:
        raise RuntimeError("MONGODB_URI must be set for /map/fit")
    store = MongoMapStore(
        uri=settings.mongodb_uri,
        db_name=settings.mongodb_db,
        embeddings_collection=settings.embeddings_collection,
        images_collection=settings.images_collection,
    )
    return MapEngine(
        store=store,
        projector_factory=CosineUmapProjector,
        cache_dir=settings.cache_dir,
    )


@app.post(
    "/map/fit",
    response_model=MapFitResponse,
    dependencies=[Depends(require_internal_token)],
)
def map_fit(request: MapFitRequest) -> MapFitResponse:
    try:
        # Reject arbitrary/garbage model keys before building the Mongo reader.
        get_model_registry().get_model(request.model_key)
        engine = get_map_engine()
        new_images = [
            (image.id, decode_fp16_base64(image.vector_fp16_b64))
            for image in request.new_images
        ]
        return engine.fit(
            model_key=request.model_key,
            mode=request.mode,
            params=request.params,
            new_images=new_images,
        )
    except KeyError as error:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=error.args[0] if error.args else str(error),
        ) from error
    except MapFitError as error:
        raise HTTPException(status_code=error.status, detail=str(error)) from error
    except ValueError as error:
        # Includes binascii.Error from malformed base64 in new_images.
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST, detail=str(error)
        ) from error
    except RuntimeError as error:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR, detail=str(error)
        ) from error
    except Exception as error:  # pragma: no cover - defensive 500 mapping
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail=f"Map fit failed: {error}",
        ) from error


def _decode_base64_image(payload: str) -> bytes:
    try:
        return base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError) as error:
        raise ValueError("Invalid base64 image payload") from error
