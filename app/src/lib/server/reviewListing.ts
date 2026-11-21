/**
 * Listing helpers shared by `/review` and `/api/review/page`.
 *
 * The grid shows each image's file size, which is not stored in the document
 * (only paths are). `stat()` per image is ~1 ms for a 200-image page, so it is
 * cheaper to measure on read than to keep a denormalised column in sync with
 * every upload, delete and cleanup replacement.
 *
 * Pixel dimensions are deliberately NOT measured here: `sharp().metadata()` is
 * ~5 ms per image, which is too slow for a listing. If the grid needs them, they
 * should be recorded at upload/backfill time and read from the document.
 */

import { stat } from 'fs/promises';
import type { AppImageData } from '$lib/server/models/imageModel';

export interface ReviewListingItem extends AppImageData {
	/** Size of the original file in bytes, or `null` when it cannot be read. */
	sizeBytes: number | null;
}

/** Attach `sizeBytes` to each document, tolerating missing files. */
export async function withFileSizes(images: AppImageData[]): Promise<ReviewListingItem[]> {
	return Promise.all(
		images.map(async (image) => {
			try {
				const info = await stat(image.imagePath);
				return { ...image, sizeBytes: info.size };
			} catch {
				// A doc whose file is missing should still list (and be deletable).
				return { ...image, sizeBytes: null };
			}
		})
	);
}
