<script lang="ts">
	import { onMount } from 'svelte';
	import { goto } from '$app/navigation';
	import {
		categoricalColor,
		checkpointCategories,
		clusterColor,
		computeBounds,
		dateColor,
		dateRange,
		densityColor,
		densityRange,
		fitTransform,
		formatDateLabel,
		hitTest,
		MAX_THUMBNAILS,
		NOISE_COLOR,
		panBy,
		parseUploadDate,
		pointRadius,
		pointerDistance,
		selectThumbnailIndices,
		THUMBNAIL_ZOOM_FACTOR,
		visibleIndices,
		worldToScreen,
		zoomAtCursor,
		type ColorMode,
		type MapCluster,
		type MapMeta,
		type MapPoint,
		type ViewTransform
	} from '$lib/mapView';
	import { embeddingQuery } from '$lib/stores/embeddingStore';

	interface Props {
		/** Resolved `model_key`; `null` means the selector has not answered yet. */
		modelKey: string | null;
	}

	let { modelKey }: Props = $props();

	const COLOR_MODES: ReadonlyArray<{ value: ColorMode; label: string }> = [
		{ value: 'cluster', label: 'Cluster' },
		{ value: 'density', label: 'Density' },
		{ value: 'date', label: 'Date' },
		{ value: 'checkpoint', label: 'Checkpoint' }
	];
	const CHECKPOINT_LEGEND_LIMIT = 12;
	const HIT_RADIUS = 9;

	let container: HTMLDivElement | undefined = $state();
	let canvas: HTMLCanvasElement | undefined = $state();
	let width = $state(0);
	let height = $state(0);

	let points = $state<MapPoint[]>([]);
	let clusters = $state<MapCluster[]>([]);
	let meta = $state<MapMeta | null>(null);
	let loading = $state(true);
	let error = $state('');

	let transform = $state<ViewTransform>({ scale: 1, offsetX: 0, offsetY: 0 });
	/** Scale at which the whole map fits; the thumbnail threshold is relative to it. */
	let baseScale = $state(1);
	/** Zoom bounds relative to the fit scale (UMAP world units are arbitrary). */
	const scaleLimits = $derived({ min: baseScale / 16, max: baseScale * 256 });
	let colorMode = $state<ColorMode>('cluster');
	let showNoise = $state(true);
	let selectedClusterId = $state<number | null>(null);
	let hoveredIndex = $state(-1);
	let pointer = $state({ x: 0, y: 0 });

	let dragging = false;
	let dragMoved = false;
	let lastPointer = { x: 0, y: 0 };
	const activePointers = new Map<number, { x: number; y: number }>();
	let pinchDistance = 0;

	const density = $derived(densityRange(points));
	const dates = $derived(dateRange(points));
	const checkpoints = $derived(checkpointCategories(points));
	const clusterLabelById = $derived(new Map(clusters.map((c) => [c.clusterId, c.label])));
	const thumbnailPathByImageId = $derived(
		new Map(
			points
				.filter((point) => point.thumbnailPath)
				.map((point) => [point.imageId, point.thumbnailPath as string])
		)
	);
	const hoveredPoint = $derived(hoveredIndex >= 0 ? (points[hoveredIndex] ?? null) : null);
	const hoveredLabel = $derived(
		hoveredPoint
			? (clusterLabelById.get(hoveredPoint.clusterId) ??
					(hoveredPoint.isNoise ? 'Noise' : `Cluster ${hoveredPoint.clusterId}`))
			: ''
	);
	const checkpointLegend = $derived(
		checkpoints.categories
			.slice(0, CHECKPOINT_LEGEND_LIMIT)
			.map((name, index) => ({ name, color: categoricalColor(index) }))
	);
	const hiddenCheckpointCount = $derived(
		Math.max(0, checkpoints.categories.length - CHECKPOINT_LEGEND_LIMIT)
	);
	const tooltipStyle = $derived(
		`left:${Math.min(pointer.x + 12, Math.max(0, width - 200))}px;` +
			`top:${Math.min(pointer.y + 12, Math.max(0, height - 110))}px;`
	);

	async function load(key: string | null) {
		if (!key) {
			loading = true;
			return;
		}

		loading = true;
		error = '';
		try {
			const response = await fetch(`/api/map?${embeddingQuery(key, { include: 'meta' })}`);
			if (!response.ok) {
				throw new Error(
					response.status === 401
						? 'Your session expired — please log in again.'
						: `Could not load the map (HTTP ${response.status}).`
				);
			}
			const body = await response.json();
			meta = body.meta ?? null;
			clusters = Array.isArray(body.clusters) ? body.clusters : [];
			points = Array.isArray(body.points) ? body.points : [];
			selectedClusterId = null;
			hoveredIndex = -1;
			fitToView();
		} catch (cause) {
			error = cause instanceof Error ? cause.message : 'Could not load the map.';
			meta = null;
			clusters = [];
			points = [];
		} finally {
			loading = false;
		}
	}

	$effect(() => {
		void load(modelKey);
	});

	// Redraw whenever the data, transform, colour mode or viewport changes.
	$effect(() => {
		draw();
	});

	function fitToView() {
		const fitted = fitTransform(computeBounds(points), width, height);
		transform = fitted;
		baseScale = fitted.scale;
	}

	function zoomBy(factor: number) {
		transform = zoomAtCursor(transform, factor, width / 2, height / 2, scaleLimits);
	}

	function toggleCluster(clusterId: number) {
		selectedClusterId = selectedClusterId === clusterId ? null : clusterId;
	}

	function coversFor(cluster: MapCluster): string[] {
		return cluster.coverImageIds
			.slice(0, 4)
			.map((imageId) => thumbnailPathByImageId.get(imageId))
			.filter((path): path is string => !!path);
	}

	// ---- canvas rendering -------------------------------------------------

	const thumbnails = new Map<string, HTMLImageElement>();
	const failedThumbnails = new Set<string>();

	function thumbnailImage(path: string): HTMLImageElement | null {
		if (failedThumbnails.has(path)) return null;
		const existing = thumbnails.get(path);
		if (existing) {
			return existing.complete && existing.naturalWidth > 0 ? existing : null;
		}

		const image = new Image();
		image.decoding = 'async';
		image.onload = () => draw();
		image.onerror = () => failedThumbnails.add(path);
		image.src = `/${path}`;
		thumbnails.set(path, image);
		return null;
	}

	function drawThumbnail(context: CanvasRenderingContext2D, point: MapPoint) {
		if (!point.thumbnailPath) return;
		const image = thumbnailImage(point.thumbnailPath);
		if (!image) return;

		const screen = worldToScreen(point.x, point.y, transform);
		const size = Math.min(96, Math.max(24, transform.scale * 0.9));
		context.globalAlpha = 0.85;
		context.drawImage(image, screen.x - size / 2, screen.y - size / 2, size, size);
		context.globalAlpha = 1;
	}

	function draw() {
		// Read every reactive input up front so each change re-runs this effect.
		const element = canvas;
		const view = transform;
		const mode = colorMode;
		const noiseVisible = showNoise;
		const selected = selectedClusterId;
		const hovered = hoveredIndex;
		const viewWidth = width;
		const viewHeight = height;
		const currentPoints = points;
		const thumbnailsFrom = baseScale * THUMBNAIL_ZOOM_FACTOR;

		if (!element || viewWidth === 0 || viewHeight === 0) return;
		const context = element.getContext('2d');
		if (!context) return;

		const ratio = window.devicePixelRatio || 1;
		const backingWidth = Math.max(1, Math.round(viewWidth * ratio));
		const backingHeight = Math.max(1, Math.round(viewHeight * ratio));
		if (element.width !== backingWidth) element.width = backingWidth;
		if (element.height !== backingHeight) element.height = backingHeight;

		context.setTransform(ratio, 0, 0, ratio, 0, 0);
		context.clearRect(0, 0, viewWidth, viewHeight);
		if (currentPoints.length === 0) return;

		// Computed once per frame: classifying every point per point would be O(n^2).
		const categoryIndex =
			mode === 'checkpoint' ? checkpointCategories(currentPoints).categoryIndex : null;

		if (view.scale >= thumbnailsFrom) {
			for (const index of selectThumbnailIndices(
				currentPoints,
				view,
				viewWidth,
				viewHeight,
				MAX_THUMBNAILS
			)) {
				drawThumbnail(context, currentPoints[index]);
			}
		}

		for (const index of visibleIndices(currentPoints, view, viewWidth, viewHeight)) {
			const point = currentPoints[index];
			if (point.isNoise && !noiseVisible) continue;

			const screen = worldToScreen(point.x, point.y, view);
			const radius = pointRadius(view.scale / baseScale);
			const dimmed = selected !== null && point.clusterId !== selected;
			const color = pointColor(point, index, mode, categoryIndex);
			context.globalAlpha = dimmed ? 0.12 : point.isNoise ? 0.6 : 0.92;
			context.beginPath();
			context.arc(screen.x, screen.y, radius, 0, Math.PI * 2);
			if (point.isNoise) {
				context.strokeStyle = color;
				context.lineWidth = 1.5;
				context.stroke();
			} else {
				context.fillStyle = color;
				context.fill();
			}
		}
		context.globalAlpha = 1;

		if (hovered >= 0 && hovered < currentPoints.length) {
			const point = currentPoints[hovered];
			const screen = worldToScreen(point.x, point.y, view);
			context.beginPath();
			context.arc(screen.x, screen.y, pointRadius(view.scale / baseScale) + 3, 0, Math.PI * 2);
			context.strokeStyle = getComputedStyle(element).getPropertyValue('--text-accent').trim();
			context.lineWidth = 2;
			context.stroke();
		}
	}

	/**
	 * Colour for one point under the current mode. Takes its inputs explicitly so
	 * `draw()` uses the snapshot it read at the top of the frame.
	 */
	function pointColor(
		point: MapPoint,
		index: number,
		mode: ColorMode,
		categoryIndex: number[] | null
	): string {
		switch (mode) {
			case 'density':
				return densityColor(point.density, density.min, density.max);
			case 'date': {
				const timestamp = parseUploadDate(point.uploadDate);
				if (timestamp === null || !dates) return NOISE_COLOR;
				return dateColor(timestamp, dates.min, dates.max);
			}
			case 'checkpoint':
				return categoricalColor(categoryIndex?.[index] ?? -1);
			case 'cluster':
			default:
				return point.isNoise ? NOISE_COLOR : clusterColor(point.clusterId);
		}
	}

	// ---- pointer interaction ---------------------------------------------

	function toCanvasPoint(event: { clientX: number; clientY: number }) {
		const element = canvas;
		if (!element) return { x: 0, y: 0 };
		const rect = element.getBoundingClientRect();
		return { x: event.clientX - rect.left, y: event.clientY - rect.top };
	}

	function onWheel(event: WheelEvent) {
		event.preventDefault();
		const position = toCanvasPoint(event);
		transform = zoomAtCursor(
			transform,
			Math.exp(-event.deltaY * 0.0015),
			position.x,
			position.y,
			scaleLimits
		);
	}

	function onPointerDown(event: PointerEvent) {
		if (event.pointerType === 'mouse' && event.button !== 0) return;
		const position = toCanvasPoint(event);
		activePointers.set(event.pointerId, position);
		dragging = true;
		dragMoved = false;
		lastPointer = position;
		canvas?.setPointerCapture(event.pointerId);
		if (activePointers.size === 2) {
			const [first, second] = [...activePointers.values()];
			pinchDistance = pointerDistance(first, second);
		}
	}

	function onPointerMove(event: PointerEvent) {
		const position = toCanvasPoint(event);
		pointer = position;
		if (activePointers.has(event.pointerId)) activePointers.set(event.pointerId, position);

		if (activePointers.size === 2) {
			const [first, second] = [...activePointers.values()];
			const distance = pointerDistance(first, second);
			if (pinchDistance > 0 && distance > 0) {
				transform = zoomAtCursor(
					transform,
					distance / pinchDistance,
					(first.x + second.x) / 2,
					(first.y + second.y) / 2,
					scaleLimits
				);
			}
			pinchDistance = distance;
			dragMoved = true;
			return;
		}

		if (dragging) {
			const dx = position.x - lastPointer.x;
			const dy = position.y - lastPointer.y;
			if (Math.abs(dx) + Math.abs(dy) > 2) dragMoved = true;
			transform = panBy(transform, dx, dy);
			lastPointer = position;
			return;
		}

		hoveredIndex = hitTest(points, transform, position.x, position.y, HIT_RADIUS);
	}

	function onPointerUp(event: PointerEvent) {
		activePointers.delete(event.pointerId);
		if (activePointers.size < 2) pinchDistance = 0;

		const moved = dragMoved;
		dragging = false;
		dragMoved = false;
		if (moved || activePointers.size > 0) return;

		const position = toCanvasPoint(event);
		const index = hitTest(points, transform, position.x, position.y, HIT_RADIUS);
		if (index >= 0) openPoint(points[index]);
	}

	function onPointerLeave() {
		hoveredIndex = -1;
	}

	function openPoint(point: MapPoint) {
		const uploadDate = point.uploadDate?.trim();
		if (uploadDate) void goto(`/posts/${uploadDate}`);
	}

	onMount(() => {
		const element = container;
		if (!element) return;

		const observer = new ResizeObserver((entries) => {
			const rect = entries[0]?.contentRect;
			if (!rect) return;
			const firstMeasure = width === 0 && height === 0;
			width = Math.max(0, Math.round(rect.width));
			height = Math.max(0, Math.round(rect.height));
			if (firstMeasure) fitToView();
		});
		observer.observe(element);
		return () => observer.disconnect();
	});
</script>

<div class="embeddingMap">
	<div class="mapToolbar">
		<label class="control">
			<span>Colour</span>
			<select bind:value={colorMode} disabled={!meta}>
				{#each COLOR_MODES as mode (mode.value)}
					<option value={mode.value}>{mode.label}</option>
				{/each}
			</select>
		</label>

		<label class="control checkbox">
			<input type="checkbox" bind:checked={showNoise} disabled={!meta} />
			<span>Show noise</span>
		</label>

		<div class="zoomControls">
			<button type="button" onclick={() => zoomBy(1.4)} disabled={!meta} aria-label="Zoom in"
				>+</button
			>
			<button type="button" onclick={() => zoomBy(1 / 1.4)} disabled={!meta} aria-label="Zoom out"
				>−</button
			>
			<button type="button" onclick={fitToView} disabled={!meta}>Fit</button>
		</div>

		{#if meta}
			<span class="mapStats">
				{meta.pointCount} points · {meta.clusterCount} clusters · {meta.noiseCount} noise
			</span>
		{/if}
	</div>

	<div class="mapBody">
		<div class="mapCanvasWrap" bind:this={container}>
			{#if loading}
				<p class="mapMessage">Loading map…</p>
			{:else if error}
				<p class="mapMessage error">{error}</p>
			{:else if !meta}
				<p class="mapMessage">
					No map has been fitted for this model yet. An admin can start one from
					<code>POST /api/map/jobs</code>.
				</p>
			{:else}
				<canvas
					bind:this={canvas}
					aria-label="Embedding map of the image library"
					onwheel={onWheel}
					onpointerdown={onPointerDown}
					onpointermove={onPointerMove}
					onpointerup={onPointerUp}
					onpointercancel={onPointerUp}
					onpointerleave={onPointerLeave}
				></canvas>
				{#if hoveredPoint}
					<div class="mapTooltip" style={tooltipStyle}>
						<strong>{hoveredLabel}</strong>
						<span>density {hoveredPoint.density.toFixed(3)}</span>
						<span>{formatDateLabel(parseUploadDate(hoveredPoint.uploadDate))}</span>
						{#if hoveredPoint.checkpoint}
							<span class="tooltipMeta">{hoveredPoint.checkpoint}</span>
						{/if}
						{#if hoveredPoint.loras?.length}
							<span class="tooltipMeta">{hoveredPoint.loras.join(', ')}</span>
						{/if}
						{#if !hoveredPoint.uploadDate}
							<span class="tooltipMeta">no post link</span>
						{/if}
					</div>
				{/if}
			{/if}
		</div>

		<aside class="mapSidebar" aria-label="Map legend">
			{#if meta && clusters.length > 0}
				<h3>Clusters</h3>
				<div class="clusterList">
					{#each clusters as cluster (cluster.clusterId)}
						{@const covers = coversFor(cluster)}
						<div class="clusterCard" class:active={selectedClusterId === cluster.clusterId}>
							<button
								type="button"
								class="clusterHead"
								onclick={() => toggleCluster(cluster.clusterId)}
								aria-pressed={selectedClusterId === cluster.clusterId}
							>
								<span class="clusterSwatch" style="background:{clusterColor(cluster.clusterId)}"
								></span>
								<span class="clusterLabel">{cluster.label || `Cluster ${cluster.clusterId}`}</span>
								<span class="clusterSize">{cluster.size}</span>
							</button>
							{#if covers.length > 0}
								<div class="clusterCovers">
									{#each covers as cover, index (index)}
										<img src="/{cover}" alt="" loading="lazy" />
									{/each}
								</div>
							{/if}
						</div>
					{/each}
				</div>
				<p class="sidebarHint">Click a cluster to highlight it; clicking a point opens its post.</p>
			{/if}

			{#if colorMode === 'checkpoint' && checkpointLegend.length > 0}
				<h3>Checkpoints</h3>
				<ul class="legendList">
					{#each checkpointLegend as entry (entry.name)}
						<li>
							<span class="legendSwatch" style="background:{entry.color}"></span>
							<span class="legendLabel">{entry.name}</span>
						</li>
					{/each}
					{#if hiddenCheckpointCount > 0}
						<li class="legendMore">+{hiddenCheckpointCount} more</li>
					{/if}
				</ul>
			{/if}
		</aside>
	</div>
</div>

<style>
	.embeddingMap {
		display: flex;
		flex-direction: column;
		gap: 10px;
		font-family: 'Montserrat', sans-serif;
		color: var(--text-primary);
	}

	.mapToolbar {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 12px;
	}

	.control {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-size: 0.75rem;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: var(--text-secondary);
	}

	.control select {
		background: var(--bg-input);
		color: var(--text-primary);
		border: 1px solid var(--border-color);
		border-radius: 6px;
		padding: 5px 8px;
		font-family: inherit;
		font-size: 0.8rem;
		text-transform: none;
		letter-spacing: normal;
	}

	.zoomControls {
		display: inline-flex;
		gap: 4px;
	}

	.zoomControls button {
		background: var(--bg-input);
		color: var(--text-primary);
		border: 1px solid var(--border-color);
		border-radius: 6px;
		min-width: 30px;
		padding: 4px 8px;
		font-family: inherit;
		cursor: pointer;
	}

	.zoomControls button:disabled,
	.control select:disabled {
		opacity: 0.5;
		cursor: default;
	}

	.mapStats {
		font-size: 0.75rem;
		color: var(--text-secondary);
	}

	.mapBody {
		display: flex;
		gap: 12px;
		align-items: stretch;
	}

	.mapCanvasWrap {
		position: relative;
		flex: 1 1 auto;
		height: 70vh;
		min-height: 420px;
	}

	canvas {
		display: block;
		width: 100%;
		height: 100%;
		background: var(--bg-secondary);
		border: 1px solid var(--border-color);
		border-radius: 8px;
		touch-action: none;
		cursor: grab;
	}

	canvas:active {
		cursor: grabbing;
	}

	.mapMessage {
		display: flex;
		align-items: center;
		justify-content: center;
		height: 100%;
		margin: 0;
		padding: 0 16px;
		text-align: center;
		color: var(--text-secondary);
		background: var(--bg-secondary);
		border: 1px solid var(--border-color);
		border-radius: 8px;
	}

	.mapMessage.error {
		color: #dc3545;
	}

	.mapTooltip {
		position: absolute;
		display: flex;
		flex-direction: column;
		gap: 2px;
		max-width: 220px;
		padding: 6px 8px;
		background: var(--bg-card);
		border: 1px solid var(--border-color);
		border-radius: 6px;
		box-shadow: 0 2px 8px rgba(0, 0, 0, 0.25);
		font-size: 0.75rem;
		color: var(--text-primary);
		pointer-events: none;
		z-index: 2;
	}

	.tooltipMeta {
		color: var(--text-secondary);
	}

	.mapSidebar {
		flex: 0 0 250px;
		width: 250px;
		max-height: 70vh;
		overflow-y: auto;
		display: flex;
		flex-direction: column;
		gap: 8px;
	}

	.mapSidebar h3 {
		margin: 0;
		font-size: 0.8rem;
		text-transform: uppercase;
		letter-spacing: 0.06em;
		color: var(--text-secondary);
	}

	.clusterList {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}

	.clusterCard {
		border: 1px solid var(--border-color);
		border-radius: 8px;
		background: var(--bg-card);
		overflow: hidden;
	}

	.clusterCard.active {
		border-color: var(--text-accent);
	}

	.clusterHead {
		display: flex;
		align-items: center;
		gap: 8px;
		width: 100%;
		padding: 6px 8px;
		background: none;
		border: none;
		cursor: pointer;
		font-family: inherit;
		color: var(--text-primary);
		text-align: left;
	}

	.clusterSwatch {
		flex: 0 0 auto;
		width: 10px;
		height: 10px;
		border-radius: 50%;
	}

	.clusterLabel {
		flex: 1 1 auto;
		font-size: 0.8rem;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.clusterSize {
		font-size: 0.7rem;
		color: var(--text-secondary);
	}

	.clusterCovers {
		display: flex;
		gap: 2px;
		padding: 0 8px 8px;
	}

	.clusterCovers img {
		width: 52px;
		height: 52px;
		object-fit: cover;
		border-radius: 4px;
	}

	.legendList {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 4px;
	}

	.legendList li {
		display: flex;
		align-items: center;
		gap: 6px;
		font-size: 0.75rem;
	}

	.legendSwatch {
		width: 10px;
		height: 10px;
		border-radius: 50%;
		flex: 0 0 auto;
	}

	.legendLabel {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}

	.legendMore {
		color: var(--text-secondary);
	}

	.sidebarHint {
		margin: 4px 0 0;
		font-size: 0.7rem;
		color: var(--text-secondary);
	}

	@media (max-width: 900px) {
		.mapBody {
			flex-direction: column;
		}

		.mapCanvasWrap {
			height: 60vh;
			min-height: 320px;
		}

		.mapSidebar {
			flex: 1 1 auto;
			width: 100%;
			max-height: none;
		}
	}
</style>
