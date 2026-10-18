export type EmbeddingTask = 'search' | 'clustering' | 'similarity' | 'document';

export interface EmbeddingModelDescriptor {
	modelKey: string;
	dim: number;
	visionTokens: number;
	serviceUrl: string;
	description?: string;
	prefix: Record<EmbeddingTask, string>;
}

export interface EmbeddingModel {
	descriptor: EmbeddingModelDescriptor;
	embedImages(images: { id: string; data: Buffer }[]): Promise<Float32Array[]>;
	embedTexts(texts: string[], task: EmbeddingTask): Promise<Float32Array[]>;
}

export interface EmbeddingServiceVectorResponse {
	model_key: string;
	dim: number;
	count: number;
	vectors_fp16_b64: string[];
}

//`/map/fit` wire contract. Field names mirror the Python schema (snake_case).
export type MapFitMode = 'refit' | 'place';

export interface MapFitParams {
	n_neighbors?: number;
	min_dist?: number;
	cluster_dim?: number;
	min_cluster_size?: number;
	density_k?: number;
	seed?: number;
}

export interface MapFitRequest {
	modelKey: string;
	mode: MapFitMode;
	params?: MapFitParams;
	newImages?: { id: string; vectorFp16B64: string }[];
}

export interface MapFitPoint {
	image_id: string;
	x: number;
	y: number;
	cluster_id: number;
	density: number;
	is_noise: boolean;
}

export interface MapFitCluster {
	cluster_id: number;
	label: string;
	terms: string[];
	size: number;
	centroid: number[];
	cover_image_ids: string[];
}

export interface MapFitMeta {
	point_count: number;
	cluster_count: number;
	noise_count: number;
	params: Record<string, number>;
}

export interface MapFitResponse {
	model_key: string;
	mode: MapFitMode;
	fitted_at: string;
	points: MapFitPoint[];
	clusters: MapFitCluster[];
	meta: MapFitMeta;
}
