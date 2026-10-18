import { RemoteEmbeddingModel } from './remoteEmbeddingModel';
import { DEFAULT_EMBEDDING_SERVICE_URL } from './serviceClient';
import type { EmbeddingModel, EmbeddingModelDescriptor, EmbeddingTask } from './types';

const DEFAULT_PREFIX: Record<EmbeddingTask, string> = {
	search: 'task: search result | query: ',
	clustering: 'task: clustering | query: ',
	similarity: 'task: sentence similarity | query: ',
	document: 'title: none | text: '
};

interface EmbeddingModelConfig {
	dim: number;
	visionTokens: number;
	description: string;
}

/**
 * The models Node is allowed to reference. This is deliberately an explicit
 * table, not a pattern match: the sidecar is configured (or not) with specific
 * keys, so a key that merely looks valid must fail here rather than at the
 * service. Adding a model is one entry here plus its sidecar adapter
 * (see plans/embeddings/03-swappability.md).
 */
const EMBEDDING_MODEL_TABLE: Record<string, EmbeddingModelConfig> = {
	'embeddinggemma-2_vis280_d768': {
		dim: 768,
		visionTokens: 280,
		description: 'Remote EmbeddingGemma 2 text+image model'
	}
};

export const DEFAULT_MODEL_KEY =
	process.env.EMBEDDING_DEFAULT_MODEL || 'embeddinggemma-2_vis280_d768';

if (!(DEFAULT_MODEL_KEY in EMBEDDING_MODEL_TABLE)) {
	throw new Error(
		`EMBEDDING_DEFAULT_MODEL "${DEFAULT_MODEL_KEY}" is not a known model key; ` +
			'add it to the descriptor table in modelRegistry.ts'
	);
}

const descriptorCache = new Map<string, EmbeddingModelDescriptor>();

function toDescriptor(modelKey: string, config: EmbeddingModelConfig): EmbeddingModelDescriptor {
	return {
		modelKey,
		dim: config.dim,
		visionTokens: config.visionTokens,
		serviceUrl: DEFAULT_EMBEDDING_SERVICE_URL,
		description: config.description,
		prefix: { ...DEFAULT_PREFIX }
	};
}

export function getEmbeddingModelDescriptor(
	modelKey: string = DEFAULT_MODEL_KEY
): EmbeddingModelDescriptor {
	const config = EMBEDDING_MODEL_TABLE[modelKey];
	if (!config) {
		throw new Error(`Unknown model key: ${modelKey}`);
	}

	const cached = descriptorCache.get(modelKey);
	if (cached) {
		return cached;
	}

	const descriptor = toDescriptor(modelKey, config);
	descriptorCache.set(modelKey, descriptor);
	return descriptor;
}

export function listEmbeddingModels(): EmbeddingModelDescriptor[] {
	return Object.keys(EMBEDDING_MODEL_TABLE).map((modelKey) =>
		getEmbeddingModelDescriptor(modelKey)
	);
}

export function getEmbeddingModel(modelKey: string = DEFAULT_MODEL_KEY): EmbeddingModel {
	return new RemoteEmbeddingModel(getEmbeddingModelDescriptor(modelKey));
}
