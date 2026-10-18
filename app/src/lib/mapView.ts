/**
 * Pure geometry and colour helpers for the embedding map canvas.
 *
 * Nothing here touches the DOM or Svelte, so zoom/pan maths, hit-testing and
 * the colour scales stay unit-testable. Canvas coordinates are CSS pixels;
 * the component scales the backing store by devicePixelRatio itself.
 */

/** A point as returned by `GET /api/map?include=meta`. */
export interface MapPoint {
	imageId: string;
	x: number;
	y: number;
	clusterId: number;
	density: number;
	isNoise: boolean;
	uploadDate?: string | null;
	checkpoint?: string | null;
	loras?: string[];
	thumbnailPath?: string | null;
}

/** A cluster as returned by `GET /api/map`. */
export interface MapCluster {
	clusterId: number;
	label: string;
	terms: string[];
	size: number;
	centroid: number[];
	coverImageIds: string[];
}

/** Map meta as returned by `GET /api/map`. */
export interface MapMeta {
	modelKey: string;
	dim: number;
	fittedAt: string;
	params: Record<string, unknown>;
	pointCount: number;
	clusterCount: number;
	noiseCount: number;
}

export type ColorMode = 'cluster' | 'density' | 'date' | 'checkpoint';

export interface ViewTransform {
	scale: number;
	offsetX: number;
	offsetY: number;
}

export interface Bounds {
	minX: number;
	minY: number;
	maxX: number;
	maxY: number;
}

export interface ScaleLimits {
	min: number;
	max: number;
}

/**
 * Fallback zoom bounds. Callers that know the fitted scale (the map component)
 * pass bounds relative to it instead, because UMAP world units are arbitrary.
 */
export const DEFAULT_SCALE_LIMITS: ScaleLimits = { min: 0.05, max: 200 };
export const DEFAULT_PADDING = 24;
/**
 * Thumbnails appear once the view is zoomed this many times past the scale at
 * which the whole map fits. Relative rather than absolute because UMAP world
 * units are arbitrary (a 32-point map can fit at scale 600).
 */
export const THUMBNAIL_ZOOM_FACTOR = 2.5;
/** Hard cap on simultaneously drawn thumbnails. */
export const MAX_THUMBNAILS = 150;
export const NOISE_COLOR = '#8b949e';
export const UNKNOWN_CATEGORY_LABEL = 'unknown';

const GOLDEN_ANGLE = 137.508;
const TAU = Math.PI * 2;

export function clampScale(scale: number, limits: ScaleLimits = DEFAULT_SCALE_LIMITS): number {
	return Math.min(limits.max, Math.max(limits.min, scale));
}

/** Normalise a value into [0, 1]; a flat range resolves to the middle. */
export function normalize(value: number, min: number, max: number): number {
	if (!(max > min)) return 0.5;
	return Math.min(1, Math.max(0, (value - min) / (max - min)));
}

export function computeBounds(points: ReadonlyArray<Pick<MapPoint, 'x' | 'y'>>): Bounds | null {
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;

	for (const point of points) {
		if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
		minX = Math.min(minX, point.x);
		minY = Math.min(minY, point.y);
		maxX = Math.max(maxX, point.x);
		maxY = Math.max(maxY, point.y);
	}

	if (!Number.isFinite(minX)) return null;
	return { minX, minY, maxX, maxY };
}

/** A transform that centres `bounds` in the viewport with `padding` on each side. */
export function fitTransform(
	bounds: Bounds | null,
	width: number,
	height: number,
	padding = DEFAULT_PADDING
): ViewTransform {
	if (!bounds || width <= 0 || height <= 0) {
		return { scale: 1, offsetX: width / 2, offsetY: height / 2 };
	}

	const innerWidth = Math.max(1, width - padding * 2);
	const innerHeight = Math.max(1, height - padding * 2);
	const spanX = bounds.maxX - bounds.minX;
	const spanY = bounds.maxY - bounds.minY;
	// Deliberately unclamped: fitting must always show the whole map, whatever
	// the world-unit span is.
	const fitted = Math.min(
		spanX > 0 ? innerWidth / spanX : Number.POSITIVE_INFINITY,
		spanY > 0 ? innerHeight / spanY : Number.POSITIVE_INFINITY
	);
	const scale = Number.isFinite(fitted) && fitted > 0 ? fitted : 1;
	const centerX = (bounds.minX + bounds.maxX) / 2;
	const centerY = (bounds.minY + bounds.maxY) / 2;

	return {
		scale,
		offsetX: width / 2 - centerX * scale,
		offsetY: height / 2 - centerY * scale
	};
}

export function worldToScreen(
	x: number,
	y: number,
	transform: ViewTransform
): { x: number; y: number } {
	return { x: x * transform.scale + transform.offsetX, y: y * transform.scale + transform.offsetY };
}

export function screenToWorld(
	x: number,
	y: number,
	transform: ViewTransform
): { x: number; y: number } {
	return {
		x: (x - transform.offsetX) / transform.scale,
		y: (y - transform.offsetY) / transform.scale
	};
}

/** Zoom by `factor` while keeping the world point under (cursorX, cursorY) fixed. */
export function zoomAtCursor(
	transform: ViewTransform,
	factor: number,
	cursorX: number,
	cursorY: number,
	limits: ScaleLimits = DEFAULT_SCALE_LIMITS
): ViewTransform {
	const scale = clampScale(transform.scale * factor, limits);
	if (scale === transform.scale) return transform;

	const world = screenToWorld(cursorX, cursorY, transform);
	return {
		scale,
		offsetX: cursorX - world.x * scale,
		offsetY: cursorY - world.y * scale
	};
}

export function panBy(transform: ViewTransform, dx: number, dy: number): ViewTransform {
	return {
		scale: transform.scale,
		offsetX: transform.offsetX + dx,
		offsetY: transform.offsetY + dy
	};
}

/** Index of the nearest point within `radius` screen pixels, or -1. */
export function hitTest(
	points: ReadonlyArray<Pick<MapPoint, 'x' | 'y'>>,
	transform: ViewTransform,
	x: number,
	y: number,
	radius = 8
): number {
	let best = -1;
	let bestDistance = radius * radius;

	for (let index = 0; index < points.length; index += 1) {
		const screen = worldToScreen(points[index].x, points[index].y, transform);
		const distance = (screen.x - x) ** 2 + (screen.y - y) ** 2;
		if (distance <= bestDistance) {
			bestDistance = distance;
			best = index;
		}
	}

	return best;
}

/** Indices of the points whose screen position falls inside the viewport. */
export function visibleIndices(
	points: ReadonlyArray<Pick<MapPoint, 'x' | 'y'>>,
	transform: ViewTransform,
	width: number,
	height: number,
	margin = 4
): number[] {
	const indices: number[] = [];
	for (let index = 0; index < points.length; index += 1) {
		const screen = worldToScreen(points[index].x, points[index].y, transform);
		if (
			screen.x >= -margin &&
			screen.x <= width + margin &&
			screen.y >= -margin &&
			screen.y <= height + margin
		) {
			indices.push(index);
		}
	}
	return indices;
}

/**
 * Visible points that have a thumbnail, densest first, capped at `cap`. The
 * cap keeps a zoomed-out 50k map from queueing 50k image loads.
 */
export function selectThumbnailIndices(
	points: ReadonlyArray<MapPoint>,
	transform: ViewTransform,
	width: number,
	height: number,
	cap = MAX_THUMBNAILS
): number[] {
	if (cap <= 0) return [];
	const candidates = visibleIndices(points, transform, width, height).filter(
		(index) => !!points[index].thumbnailPath
	);
	if (candidates.length <= cap) return candidates;

	return candidates
		.sort((a, b) => {
			const byDensity = points[b].density - points[a].density;
			return byDensity !== 0 ? byDensity : a - b;
		})
		.slice(0, cap)
		.sort((a, b) => a - b);
}

export function densityRange(points: ReadonlyArray<Pick<MapPoint, 'density'>>): {
	min: number;
	max: number;
} {
	let min = Number.POSITIVE_INFINITY;
	let max = Number.NEGATIVE_INFINITY;
	for (const point of points) {
		if (!Number.isFinite(point.density)) continue;
		min = Math.min(min, point.density);
		max = Math.max(max, point.density);
	}
	return Number.isFinite(min) ? { min, max } : { min: 0, max: 1 };
}

/** Sparse (blue) to dense (red) density gradient. */
export function densityColor(value: number, min: number, max: number): string {
	const hue = 220 - 220 * normalize(value, min, max);
	return `hsl(${hue.toFixed(1)}, 78%, 55%)`;
}

/** Timestamp for an `uploadDate` (epoch-ms string, legacy ISO, or anything Date can parse). */
export function parseUploadDate(uploadDate: string | null | undefined): number | null {
	if (uploadDate === null || uploadDate === undefined) return null;
	const trimmed = uploadDate.trim();
	if (trimmed === '') return null;

	const numeric = Number(trimmed);
	if (Number.isFinite(numeric)) return numeric;

	const parsed = Date.parse(trimmed);
	return Number.isNaN(parsed) ? null : parsed;
}

export function formatDateLabel(timestamp: number | null): string {
	if (timestamp === null) return 'unknown date';
	const date = new Date(timestamp);
	if (Number.isNaN(date.getTime())) return 'unknown date';
	return date.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function dateRange(
	points: ReadonlyArray<Pick<MapPoint, 'uploadDate'>>
): { min: number; max: number } | null {
	let min = Number.POSITIVE_INFINITY;
	let max = Number.NEGATIVE_INFINITY;
	for (const point of points) {
		const timestamp = parseUploadDate(point.uploadDate);
		if (timestamp === null) continue;
		min = Math.min(min, timestamp);
		max = Math.max(max, timestamp);
	}
	return Number.isFinite(min) ? { min, max } : null;
}

/** Old (indigo) to new (orange) date gradient. */
export function dateColor(timestamp: number, min: number, max: number): string {
	const hue = 240 - 220 * normalize(timestamp, min, max);
	return `hsl(${hue.toFixed(1)}, 70%, 55%)`;
}

export interface DateBucket {
	start: number;
	end: number;
	count: number;
}

export interface DateBuckets {
	min: number;
	max: number;
	bucketCount: number;
	buckets: DateBucket[];
	/** Per-point bucket index, or -1 for a point without a usable date. */
	bucketOf: number[];
}

/**
 * Uniformly bucket points by `uploadDate` (oldest first). Returns null when no
 * point has a parseable date.
 */
export function dateBuckets(
	points: ReadonlyArray<Pick<MapPoint, 'uploadDate'>>,
	count = 6
): DateBuckets | null {
	const range = dateRange(points);
	if (!range) return null;

	const bucketCount = Math.max(1, Math.floor(count));
	const span = range.max - range.min;
	const buckets: DateBucket[] = Array.from({ length: bucketCount }, (_, index) => {
		const start = range.min + (span * index) / bucketCount;
		const end =
			index === bucketCount - 1 ? range.max : range.min + (span * (index + 1)) / bucketCount;
		return { start, end, count: 0 };
	});
	const bucketOf: number[] = [];

	for (const point of points) {
		const timestamp = parseUploadDate(point.uploadDate);
		if (timestamp === null) {
			bucketOf.push(-1);
			continue;
		}
		const raw = span > 0 ? ((timestamp - range.min) / span) * bucketCount : 0;
		const index = Math.min(bucketCount - 1, Math.max(0, Math.floor(raw)));
		buckets[index].count += 1;
		bucketOf.push(index);
	}

	return { min: range.min, max: range.max, bucketCount, buckets, bucketOf };
}

export interface CheckpointCategories {
	/** Distinct non-empty checkpoints, in first-seen order. */
	categories: string[];
	/** Per-point category index, or -1 for a point without a checkpoint. */
	categoryIndex: number[];
}

export function checkpointCategories(
	points: ReadonlyArray<Pick<MapPoint, 'checkpoint'>>
): CheckpointCategories {
	const categories: string[] = [];
	const lookup = new Map<string, number>();
	const categoryIndex: number[] = [];

	for (const point of points) {
		const name = point.checkpoint?.trim();
		if (!name) {
			categoryIndex.push(-1);
			continue;
		}
		let index = lookup.get(name);
		if (index === undefined) {
			index = categories.length;
			categories.push(name);
			lookup.set(name, index);
		}
		categoryIndex.push(index);
	}

	return { categories, categoryIndex };
}

/** Stable golden-angle categorical hue; `-1` (no category) resolves to grey. */
export function categoricalColor(index: number): string {
	if (index < 0) return NOISE_COLOR;
	const hue = (((index * GOLDEN_ANGLE) % 360) + 360) % 360;
	return `hsl(${hue.toFixed(1)}, 65%, 55%)`;
}

export function clusterColor(clusterId: number): string {
	return categoricalColor(clusterId);
}

export function pointRadius(scale: number, base = 3): number {
	return Math.min(6, Math.max(2, base * Math.sqrt(Math.max(scale, 0.01))));
}

/** Rotation-safe distance for the two-pointer pinch gesture. */
export function pointerDistance(
	first: { x: number; y: number },
	second: { x: number; y: number }
): number {
	return Math.hypot(first.x - second.x, first.y - second.y);
}

export { TAU };
