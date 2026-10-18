import type { AppImageData } from '$lib/server/models/imageModel';

/** How many image ids are looked up per Mongo query when enriching map points. */
export const POINT_META_CHUNK_SIZE = 100;

/** Per-point display metadata joined onto `GET /api/map?include=meta`. */
export interface MapPointMeta {
	uploadDate: string | null;
	checkpoint: string | null;
	loras: string[];
	thumbnailPath: string | null;
}

export interface GenerationMeta {
	checkpoint: string | null;
	loras: string[];
}

const CHECKPOINT_LINE = /^(?:model|checkpoint)\s*:\s*(.+)$/i;
const LORA_LINE = /^lora\s*:\s*(.+)$/i;

/**
 * Read checkpoint/LoRA names out of `embPrompt.metadata` lines. Writers emit
 * `Model: <name>` (A1111/ComfyUI), `Checkpoint: <name>`, and
 * `Lora: <name> (<strength>)`. Matching is case-insensitive; the first
 * checkpoint wins and every LoRA line is collected in order.
 */
export function deriveGenerationMeta(metadata: string[] | null | undefined): GenerationMeta {
	let checkpoint: string | null = null;
	const loras: string[] = [];

	for (const raw of metadata ?? []) {
		if (typeof raw !== 'string') continue;
		const line = raw.trim();
		if (!line) continue;

		if (checkpoint === null) {
			const match = CHECKPOINT_LINE.exec(line);
			const value = match?.[1]?.trim();
			if (value) {
				checkpoint = value;
				continue;
			}
		}

		const lora = LORA_LINE.exec(line)?.[1]?.trim();
		if (lora) loras.push(lora);
	}

	return { checkpoint, loras };
}

/** Project an image document onto the fields the map overlay needs. */
export function toPointMeta(image: AppImageData): MapPointMeta {
	const { checkpoint, loras } = deriveGenerationMeta(image.embPrompt?.metadata);
	return {
		uploadDate: image.uploadDate ?? null,
		checkpoint,
		loras,
		thumbnailPath: image.thumbnailPath ?? null
	};
}

export interface PointImageSource {
	getImagesByIds(ids: string[]): Promise<AppImageData[]>;
}

/** Split `items` into consecutive batches of at most `size`. */
export function chunkItems<T>(items: readonly T[], size = POINT_META_CHUNK_SIZE): T[][] {
	if (!Number.isInteger(size) || size < 1) {
		throw new Error('chunk size must be a positive integer');
	}
	const batches: T[][] = [];
	for (let index = 0; index < items.length; index += size) {
		batches.push(items.slice(index, index + size));
	}
	return batches;
}

/**
 * Build the imageId -> metadata join for a set of map points. Ids are
 * de-duplicated and looked up in chunks so a large map never builds one giant
 * `$in`. Points whose image row is gone are simply absent from the map and the
 * caller falls back to nulls.
 */
export function createPointMetaLoader(images: PointImageSource, size = POINT_META_CHUNK_SIZE) {
	return async function loadPointMeta(
		points: ReadonlyArray<{ imageId: string }>
	): Promise<Map<string, MapPointMeta>> {
		const metaById = new Map<string, MapPointMeta>();
		const ids = [...new Set(points.map((point) => point.imageId))];
		for (const batch of chunkItems(ids, size)) {
			const rows = await images.getImagesByIds(batch);
			for (const row of rows) {
				metaById.set(String(row._id), toPointMeta(row));
			}
		}
		return metaById;
	};
}
