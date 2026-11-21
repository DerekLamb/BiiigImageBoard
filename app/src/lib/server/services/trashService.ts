/**
 * Trash service — soft delete with restore.
 *
 * "Delete" in this app used to mean `fs.unlink`: the bytes were gone and the
 * doc was removed in one shot, so a mistaken bulk delete was unrecoverable.
 * With the explorer view deleting 40+ images per gesture, that is too sharp an
 * edge, so deletion now moves the files into `trash/<id>/` and writes a
 * `record.json` snapshot of the doc. The DB doc is still removed (listings and
 * counts keep their existing semantics — no query had to learn about a
 * `deletedAt` flag), and restore re-inserts the doc and moves the files back.
 *
 * See `imagePaths.ts` for the full on-disk layout.
 *
 * Not covered here: files removed by `dedupService` (duplicate removal) and by
 * `cleanupService` (generated replacements) still unlink directly. Those are
 * deliberate, automated removals rather than user gestures.
 */

import fs from 'fs/promises';
import path from 'path';
import { ImageModel, type AppImageData } from '$lib/server/models/imageModel';
import { previewPathFor, trashDirFor } from './imagePaths';

export interface TrashRecord {
	/** ISO timestamp of the delete gesture. */
	deletedAt: string;
	id: string;
	/** Paths the files came from, so restore can put them back exactly. */
	imagePath: string;
	thumbnailPath?: string;
	previewPath?: string;
	/** Full doc snapshot; restore re-inserts this verbatim. */
	doc: AppImageData;
}

export interface TrashResult {
	success: boolean;
	message: string;
	id: string;
}

const RECORD_FILE = 'record.json';
const TRASHED_IMAGE_FILE = 'image';

export class TrashService {
	/**
	 * @param root Directory the relative paths in `imagePaths.ts` resolve
	 *   against. Defaults to the app's working directory; tests pass a temp
	 *   directory so they never touch real uploads.
	 */
	constructor(private root: string = process.cwd()) {}

	private abs(relativePath: string): string {
		return path.join(this.root, relativePath);
	}

	/** Move a file, falling back to copy+unlink when rename crosses devices. */
	private async move(fromRelative: string, toRelative: string): Promise<boolean> {
		const from = this.abs(fromRelative);
		const to = this.abs(toRelative);

		try {
			await fs.mkdir(path.dirname(to), { recursive: true });
			await fs.rename(from, to);
			return true;
		} catch (error: any) {
			if (error?.code !== 'EXDEV') {
				return false;
			}
			try {
				await fs.copyFile(from, to);
				await fs.unlink(from);
				return true;
			} catch {
				return false;
			}
		}
	}

	private async exists(relativePath: string): Promise<boolean> {
		try {
			await fs.access(this.abs(relativePath));
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Soft-delete one image: move image/thumbnail/preview into `trash/<id>/`,
	 * write the record, then remove the DB doc. If the doc removal fails the
	 * files are moved back so the image is never left half-deleted.
	 */
	async trashImage(image: AppImageData): Promise<TrashResult> {
		const id = image._id;
		let dir: string;
		try {
			dir = trashDirFor(id);
		} catch (error: any) {
			return { success: false, message: error.message, id };
		}

		const extension = path.extname(image.imagePath || image.sanitizedFilename || '');
		// Prefer the path recorded on the doc (set by the backfill); fall back to the
		// derived name so an image whose preview was generated without a doc update
		// still gets its preview moved to the trash.
		const previewPath = image.previewPath || previewPathFor(image.uploadDate);

		const record: TrashRecord = {
			deletedAt: new Date().toISOString(),
			id,
			imagePath: image.imagePath,
			thumbnailPath: image.thumbnailPath || undefined,
			previewPath: (await this.exists(previewPath)) ? previewPath : undefined,
			doc: image
		};

		const moved: Array<{ from: string; to: string }> = [];

		// The image file is the one that matters; a missing thumbnail or preview
		// should never block the delete.
		if (await this.exists(image.imagePath)) {
			const to = `${dir}${TRASHED_IMAGE_FILE}${extension}`;
			if (!(await this.move(image.imagePath, to))) {
				return { success: false, message: `Could not move ${image.imagePath} to trash`, id };
			}
			moved.push({ from: image.imagePath, to });
		}

		if (record.thumbnailPath && (await this.exists(record.thumbnailPath))) {
			const to = `${dir}thumb.webp`;
			if (await this.move(record.thumbnailPath, to)) moved.push({ from: record.thumbnailPath, to });
		}

		if (record.previewPath && (await this.exists(record.previewPath))) {
			const to = `${dir}preview.webp`;
			if (await this.move(record.previewPath, to)) moved.push({ from: record.previewPath, to });
		}

		try {
			// The folder may not exist yet when no files were moved (already-missing
			// image), so create it explicitly rather than relying on move().
			await fs.mkdir(this.abs(dir), { recursive: true });
			await fs.writeFile(this.abs(`${dir}${RECORD_FILE}`), JSON.stringify(record, null, '\t'));
		} catch (error: any) {
			await this.rollback(moved, dir);
			return { success: false, message: `Could not write trash record: ${error.message}`, id };
		}

		const deleted = await ImageModel.deleteImage(id);
		if (!deleted.success) {
			await this.rollback(moved, dir);
			return { success: false, message: 'Failed to remove image record', id };
		}

		return { success: true, message: 'Image moved to trash', id };
	}

	/** Restore a trashed image: files back to their original paths, doc re-inserted. */
	async restoreImage(id: string): Promise<TrashResult> {
		let dir: string;
		try {
			dir = trashDirFor(id);
		} catch (error: any) {
			return { success: false, message: error.message, id };
		}

		let record: TrashRecord;
		try {
			record = JSON.parse(await fs.readFile(this.abs(`${dir}${RECORD_FILE}`), 'utf8'));
		} catch {
			return { success: false, message: 'No trash record for this image', id };
		}

		const extension = path.extname(record.imagePath);
		const trashedImage = `${dir}${TRASHED_IMAGE_FILE}${extension}`;
		const moved: Array<{ from: string; to: string }> = [];

		if (await this.exists(trashedImage)) {
			if (!(await this.move(trashedImage, record.imagePath))) {
				return { success: false, message: 'Could not move image back into place', id };
			}
			moved.push({ from: trashedImage, to: record.imagePath });
		}

		if (record.thumbnailPath && (await this.exists(`${dir}thumb.webp`))) {
			if (await this.move(`${dir}thumb.webp`, record.thumbnailPath)) {
				moved.push({ from: `${dir}thumb.webp`, to: record.thumbnailPath });
			}
		}

		if (record.previewPath && (await this.exists(`${dir}preview.webp`))) {
			if (await this.move(`${dir}preview.webp`, record.previewPath)) {
				moved.push({ from: `${dir}preview.webp`, to: record.previewPath });
			}
		}

		try {
			await ImageModel.addImage(record.doc);
		} catch (error: any) {
			// Put the files back in the trash so the entry is not lost.
			for (const entry of moved.reverse()) {
				await this.move(entry.to, entry.from);
			}
			return { success: false, message: `Could not restore image record: ${error.message}`, id };
		}

		await fs.rm(this.abs(dir), { recursive: true, force: true });
		return { success: true, message: 'Image restored', id };
	}

	/** Trash entries, newest first. */
	async listTrash(): Promise<TrashRecord[]> {
		const records: TrashRecord[] = [];
		let entries: string[];
		try {
			entries = await fs.readdir(this.abs('trash/'));
		} catch {
			return records;
		}

		for (const entry of entries) {
			try {
				const raw = await fs.readFile(this.abs(`trash/${entry}/${RECORD_FILE}`), 'utf8');
				records.push(JSON.parse(raw));
			} catch {
				// A folder without a readable record is not a restore point; skip it.
			}
		}

		return records.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
	}

	/** Permanently remove trash entries older than `maxAgeDays`. */
	async purge(maxAgeDays = 7): Promise<{ purged: number; failed: number }> {
		const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
		let purged = 0;
		let failed = 0;

		for (const record of await this.listTrash()) {
			if (new Date(record.deletedAt).getTime() > cutoff) continue;
			try {
				await fs.rm(this.abs(trashDirFor(record.id)), { recursive: true, force: true });
				purged++;
			} catch {
				failed++;
			}
		}

		return { purged, failed };
	}

	/** Undo a partial trash: move the files back, then drop the empty folder. */
	private async rollback(moved: Array<{ from: string; to: string }>, dir: string): Promise<void> {
		for (const entry of moved.reverse()) {
			await this.move(entry.to, entry.from);
		}
		await fs.rm(this.abs(dir), { recursive: true, force: true });
	}
}

export const trashService = new TrashService();
