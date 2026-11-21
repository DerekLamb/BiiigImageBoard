/**
 * Canonical on-disk layout for image files.
 *
 * Every path stored in the database (`imagePath`, `thumbnailPath`, and the
 * future `previewPath`) is RELATIVE to the app's working directory and uses
 * forward slashes, e.g. `images/1786767519495.jpg`. Callers prepend `/` when
 * building a URL (`/images/...`), and the `/images/[slug]` route serves it.
 *
 * Layout
 * ------
 *   app/
 *     images/                                  original uploads
 *       1786767519495.jpg                      = `${uploadDate}.${ext}`
 *       1787543920552.png                      (may be 4096x4096, ~16 MB)
 *
 *     thumb/                                   generated thumbnails (200 px wide)
 *       1786767519495_thmb.webp                = `${uploadDate}_thmb.webp`
 *
 *     preview/                                 generated previews (720 px long edge)
 *       1786767519495_prev.webp                = `${uploadDate}_prev.webp`
 *
 *     trash/                                   soft-deleted images, one folder per id
 *       1786767519495/                         = the image's `_id`
 *         image.jpg                            original, kept under its own extension
 *         thumb.webp                           thumbnail, if one existed
 *         preview.webp                         preview, if one existed
 *         record.json                          { deletedAt, paths, doc } snapshot
 *
 * Rules
 * -----
 * - A directory constant always ends with `/`; join with plain string
 *   concatenation or `path.join` — both are safe because the segments are
 *   already slash-separated.
 * - `uploadDate` is the unique timestamp used as the filename stem. It is NOT
 *   the same as `sanitizedFilename`; both are stored on the doc and both are
 *   trusted input here (they were generated at upload time).
 * - Trash entries are addressed by image `_id`, never by filename, so two
 *   images that once shared a filename can never collide.
 * - Nothing outside these directories is written. `fileController` keeps an
 *   allow-list (`allowedDirectories`) that must include `trash/` for the
 *   restore path to be reachable through the file API.
 */

export const IMAGE_DIR = 'images/';
export const THUMB_DIR = 'thumb/';
export const PREVIEW_DIR = 'preview/';
export const TRASH_DIR = 'trash/';

/** `${uploadDate}_thmb.webp` — must match `localImageProcessing.createThumbnail`. */
export function thumbnailPathFor(uploadDate: string): string {
	return `${THUMB_DIR}${uploadDate}_thmb.webp`;
}

/** `${uploadDate}_prev.webp` — the 720 px grid preview. */
export function previewPathFor(uploadDate: string): string {
	return `${PREVIEW_DIR}${uploadDate}_prev.webp`;
}

/**
 * Folder name for a trashed image. `_id` is normally a hex hash, but the DB
 * also holds older ObjectId strings, so anything outside `[A-Za-z0-9_-]` is
 * rejected rather than sanitised into a different name.
 */
export function trashDirFor(id: string): string {
	if (!/^[A-Za-z0-9_-]+$/.test(id)) {
		throw new Error(`Refusing to build a trash path from unsafe id: ${id}`);
	}
	return `${TRASH_DIR}${id}/`;
}
