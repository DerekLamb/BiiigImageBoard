import { describe, expect, it } from 'vitest';
import {
	categoricalColor,
	checkpointCategories,
	clampScale,
	clusterColor,
	computeBounds,
	dateBuckets,
	dateColor,
	dateRange,
	densityColor,
	densityRange,
	DEFAULT_SCALE_LIMITS,
	fitTransform,
	formatDateLabel,
	hitTest,
	normalize,
	NOISE_COLOR,
	parseUploadDate,
	panBy,
	pointRadius,
	pointerDistance,
	screenToWorld,
	selectThumbnailIndices,
	visibleIndices,
	worldToScreen,
	zoomAtCursor,
	type MapPoint
} from '$lib/mapView';

function point(overrides: Partial<MapPoint>): MapPoint {
	return {
		imageId: 'img',
		x: 0,
		y: 0,
		clusterId: 0,
		density: 0,
		isNoise: false,
		...overrides
	};
}

describe('geometry', () => {
	it('computes bounds and ignores non-finite coordinates', () => {
		expect(computeBounds([])).toBeNull();
		expect(computeBounds([point({ x: 1, y: 2 }), point({ x: -3, y: 5 })])).toEqual({
			minX: -3,
			minY: 2,
			maxX: 1,
			maxY: 5
		});
		expect(computeBounds([point({ x: Number.NaN, y: 0 }), point({ x: 2, y: 2 })])).toEqual({
			minX: 2,
			minY: 2,
			maxX: 2,
			maxY: 2
		});
	});

	it('fits bounds into the viewport with padding and centres them', () => {
		const transform = fitTransform({ minX: 0, minY: 0, maxX: 100, maxY: 50 }, 400, 200, 20);
		// height is the tighter axis: (200 - 2*20) / 50 = 3.2
		expect(transform.scale).toBeCloseTo(3.2, 6);
		const topLeft = worldToScreen(0, 0, transform);
		const bottomRight = worldToScreen(100, 50, transform);
		expect(topLeft.x).toBeCloseTo(40, 6);
		expect(topLeft.y).toBeCloseTo(20, 6);
		expect(bottomRight.x).toBeCloseTo(360, 6);
		expect(bottomRight.y).toBeCloseTo(180, 6);
	});

	it('falls back to a centred identity transform for a degenerate viewport', () => {
		expect(fitTransform(null, 0, 0)).toEqual({ scale: 1, offsetX: 0, offsetY: 0 });
		expect(fitTransform({ minX: 0, minY: 0, maxX: 0, maxY: 0 }, 200, 100)).toEqual({
			scale: 1,
			offsetX: 100,
			offsetY: 50
		});
	});

	it('round-trips world <-> screen', () => {
		const transform = { scale: 2.5, offsetX: 30, offsetY: -10 };
		const screen = worldToScreen(4, -6, transform);
		expect(screen).toEqual({ x: 40, y: -25 });
		expect(screenToWorld(screen.x, screen.y, transform)).toEqual({ x: 4, y: -6 });
	});

	it('keeps the world point under the cursor fixed while zooming', () => {
		const before = { scale: 1, offsetX: 10, offsetY: 20 };
		const world = screenToWorld(150, 90, before);
		const after = zoomAtCursor(before, 2, 150, 90);
		expect(after.scale).toBe(2);
		expect(worldToScreen(world.x, world.y, after)).toEqual({ x: 150, y: 90 });
	});

	it('clamps zoom at the configured maximum and leaves the transform alone', () => {
		const transform = { scale: DEFAULT_SCALE_LIMITS.max, offsetX: 0, offsetY: 0 };
		expect(zoomAtCursor(transform, 2, 10, 10)).toBe(transform);
		expect(clampScale(0.0001)).toBeGreaterThan(0);
	});

	it('honours caller-supplied zoom limits', () => {
		const limits = { min: 1, max: 1000 };
		expect(zoomAtCursor({ scale: 200, offsetX: 0, offsetY: 0 }, 2, 0, 0, limits).scale).toBe(400);
		expect(zoomAtCursor({ scale: 1000, offsetX: 0, offsetY: 0 }, 2, 0, 0, limits).scale).toBe(1000);
	});

	it('fits arbitrary world-unit spans without clamping the scale', () => {
		const transform = fitTransform({ minX: 0, minY: 0, maxX: 0.001, maxY: 0.001 }, 1000, 1000);
		expect(transform.scale).toBeGreaterThan(DEFAULT_SCALE_LIMITS.max);
	});

	it('pans by the drag delta', () => {
		expect(panBy({ scale: 2, offsetX: 1, offsetY: 2 }, 5, -3)).toEqual({
			scale: 2,
			offsetX: 6,
			offsetY: -1
		});
	});

	it('hit-tests the nearest point within the radius', () => {
		const points = [point({ x: 0, y: 0 }), point({ imageId: 'b', x: 100, y: 0 })];
		const transform = { scale: 1, offsetX: 0, offsetY: 0 };
		expect(hitTest(points, transform, 2, 1, 8)).toBe(0);
		expect(hitTest(points, transform, 101, 0, 8)).toBe(1);
		expect(hitTest(points, transform, 50, 50, 8)).toBe(-1);
	});

	it('reports only points inside the viewport as visible', () => {
		const points = [
			point({ x: 5, y: 5 }),
			point({ imageId: 'b', x: 500, y: 5 }),
			point({ imageId: 'c', x: 50, y: 50 })
		];
		const transform = { scale: 1, offsetX: 0, offsetY: 0 };
		expect(visibleIndices(points, transform, 100, 100)).toEqual([0, 2]);
	});

	it('caps thumbnails at the densest visible points', () => {
		const points = [
			point({ imageId: 'a', x: 10, y: 10, density: 0.1, thumbnailPath: 't/a.jpg' }),
			point({ imageId: 'b', x: 20, y: 20, density: 0.9, thumbnailPath: 't/b.jpg' }),
			point({ imageId: 'c', x: 30, y: 30, density: 0.5, thumbnailPath: 't/c.jpg' }),
			point({ imageId: 'd', x: 40, y: 40, density: 1 })
		];
		const transform = { scale: 1, offsetX: 0, offsetY: 0 };
		expect(selectThumbnailIndices(points, transform, 100, 100, 2)).toEqual([1, 2]);
		expect(selectThumbnailIndices(points, transform, 100, 100, 0)).toEqual([]);
	});
});

describe('colour scales', () => {
	it('normalises flat ranges to the middle', () => {
		expect(normalize(5, 5, 5)).toBe(0.5);
		expect(normalize(0, 0, 10)).toBe(0);
		expect(normalize(20, 0, 10)).toBe(1);
	});

	it('derives the density range and gradient endpoints', () => {
		expect(densityRange([point({ density: 0.2 }), point({ density: 0.8 })])).toEqual({
			min: 0.2,
			max: 0.8
		});
		expect(densityRange([])).toEqual({ min: 0, max: 1 });
		expect(densityColor(0.2, 0.2, 0.8)).toBe('hsl(220.0, 78%, 55%)');
		expect(densityColor(0.8, 0.2, 0.8)).toBe('hsl(0.0, 78%, 55%)');
	});

	it('parses epoch-ms strings, ISO strings and rejects junk', () => {
		expect(parseUploadDate('1700000000000')).toBe(1700000000000);
		expect(parseUploadDate('2024-02-01T00:00:00.000Z')).toBe(
			Date.parse('2024-02-01T00:00:00.000Z')
		);
		expect(parseUploadDate('not a date')).toBeNull();
		expect(parseUploadDate('')).toBeNull();
		expect(parseUploadDate(null)).toBeNull();
	});

	it('formats a date label and tolerates unknown dates', () => {
		expect(formatDateLabel(null)).toBe('unknown date');
		expect(formatDateLabel(1700000000000)).not.toBe('unknown date');
	});

	it('derives a date range and gradient endpoints', () => {
		const points = [point({ uploadDate: '1000' }), point({ uploadDate: '3000' })];
		expect(dateRange(points)).toEqual({ min: 1000, max: 3000 });
		expect(dateRange([point({ uploadDate: 'bad' })])).toBeNull();
		expect(dateColor(1000, 1000, 3000)).toBe('hsl(240.0, 70%, 55%)');
		expect(dateColor(3000, 1000, 3000)).toBe('hsl(20.0, 70%, 55%)');
	});

	it('buckets points by date and flags undated points', () => {
		const buckets = dateBuckets(
			[
				point({ uploadDate: '0' }),
				point({ uploadDate: '50' }),
				point({ uploadDate: '100' }),
				point({ uploadDate: null })
			],
			2
		);
		expect(buckets?.bucketCount).toBe(2);
		// span 0..100 in 2 buckets: 0 -> bucket 0, 50 and 100 -> bucket 1
		expect(buckets?.buckets.map((bucket) => bucket.count)).toEqual([1, 2]);
		expect(buckets?.bucketOf).toEqual([0, 1, 1, -1]);
		expect(dateBuckets([point({ uploadDate: null })])).toBeNull();
	});

	it('categorises checkpoints in first-seen order', () => {
		const { categories, categoryIndex } = checkpointCategories([
			point({ checkpoint: 'a' }),
			point({ checkpoint: null }),
			point({ checkpoint: 'b' }),
			point({ checkpoint: 'a' })
		]);
		expect(categories).toEqual(['a', 'b']);
		expect(categoryIndex).toEqual([0, -1, 1, 0]);
	});

	it('gives distinct deterministic colours and greys the unknown category', () => {
		expect(categoricalColor(-1)).toBe(NOISE_COLOR);
		expect(categoricalColor(0)).toBe(clusterColor(0));
		expect(categoricalColor(1)).not.toBe(categoricalColor(2));
		expect(categoricalColor(2)).toBe(categoricalColor(2));
	});

	it('scales the point radius within bounds', () => {
		expect(pointRadius(0.5)).toBeGreaterThanOrEqual(2);
		expect(pointRadius(1000)).toBeLessThanOrEqual(6);
		expect(pointerDistance({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(5);
	});
});
