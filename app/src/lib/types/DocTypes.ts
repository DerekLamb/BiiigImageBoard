import type { ObjectId } from 'mongodb';

interface BaseDoc {
	name: string;
	uploadDate: string;
}

export interface BaseGroup extends BaseDoc {
	name: string; // name of group
	type: 'group';
	uploadDate: string; // date group was created
	children: string[]; // contains the ids of imageDoc or other GroupDoc(s), will need to handle making sure only goes three levels deep for groups
	thumbnailPaths?: string[]; //thumbnail of children
	group: string[]; // needs considerations
	groupType: string; // possible extension, unsure what to use for now
	groupTags: string[]; // tags for the group
	depth?: number;
}

/**
 * Structured embedded prompt data extracted from image metadata.
 * Supports A1111, CivitAI, and ComfyUI formats.
 */
export interface EmbeddedPrompt {
	/** Source format: 'a1111' | 'civitai' | 'comfyui' | 'unknown' */
	source: string;
	/** Positive prompt terms/tags */
	positive: string[];
	/** Negative prompt terms/tags */
	negative: string[];
	/** Generation metadata (steps, sampler, CFG, etc.) */
	metadata: string[];
	/** Original raw prompt text for re-parsing or display */
	raw?: string;
}

export interface BaseImage {
	// should extend BaseDoc
	type: 'image' | 'video';
	originalName: string;
	sanitizedFilename: string;
	imagePath: string;
	uploadDate: string;
	thumbnailPath?: string;
	/**
	 * 720 px webp preview used by the grid views (`preview/<uploadDate>_prev.webp`).
	 * Optional and set by the backfill script, not by the request path: a grid
	 * must render correctly with only `thumbnailPath`, so nothing may treat a
	 * missing preview as an error.
	 */
	previewPath?: string;
	group: string[];
	tags: string[];
	/** Materialized normalized tags + positive prompt terms for indexed search. */
	searchTerms?: string[];
	/** Structured embedded prompt data from image metadata */
	embPrompt?: EmbeddedPrompt;
	/**
	 * Terminal marker for prompt extraction: the image file has been scanned
	 * and (when found:false) carries no extractable prompt metadata. Keeps
	 * unextractable files from occupying the processing queue forever. Written
	 * by the image processor and scripts/backfill-prompts.mjs.
	 */
	promptScan?: { at: string; found: boolean; error?: string };
	related?: string[];
	favorite?: string[];
	hidden?: string[];
	/** Training caption for diffusion model training (separate from embPrompt) */
	trainingPrompt?: string;
	/** Status of cleanup processing pipeline */
	cleanupStatus?: 'none' | 'pending' | 'processing' | 'completed' | 'failed';
	/**
	 * Terminal markers for processing stages that failed permanently (e.g.
	 * corrupt/undecodable files). A present stage key keeps the file out of
	 * that processing queue; the value is the error message, for diagnosis.
	 * To retry after replacing the file on disk, unset the key, e.g.:
	 *   db.testimages.updateOne({_id: ObjectId('...')}, {$unset: {'processFailed.thumbnail': ''}})
	 */
	processFailed?: { thumbnail?: string; dhash?: string; videoThumbnail?: string };
	/** Difference hash for perceptual similarity detection (64-bit, 16 hex chars) */
	dhash?: string;
}

export interface GroupDoc extends BaseGroup {
	_id: ObjectId;
}

export interface ImageDoc extends BaseImage {
	_id: ObjectId;
}

export interface AppGroup extends BaseGroup {
	_id: string;
}

export interface AppImage extends BaseImage {
	_id: string;
}

export interface UploadEvent {
	_id: string;
	type: 'uploadEvent';
	startDate: string;
	endDate: string;
	imageCount: number;
	imageIds: string[];
	thumbnailPaths: string[];
}

export type AppContent = AppImage | AppGroup | UploadEvent;
