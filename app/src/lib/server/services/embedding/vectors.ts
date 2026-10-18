export interface CosineTopKMatch {
	index: number;
	score: number;
}

export function assertFinite(vector: ArrayLike<number>): void {
	for (let index = 0; index < vector.length; index += 1) {
		const value = vector[index];
		if (!Number.isFinite(value)) {
			throw new Error(`Vector contains a non-finite value at index ${index}`);
		}
	}
}

export function l2normalize(vector: ArrayLike<number>): Float32Array {
	let sumSquares = 0;
	for (let index = 0; index < vector.length; index += 1) {
		const value = vector[index] ?? 0;
		sumSquares += value * value;
	}

	const output = new Float32Array(vector.length);
	if (sumSquares === 0) {
		for (let index = 0; index < vector.length; index += 1) {
			output[index] = vector[index] ?? 0;
		}
		return output;
	}

	const scale = 1 / Math.sqrt(sumSquares);
	for (let index = 0; index < vector.length; index += 1) {
		output[index] = (vector[index] ?? 0) * scale;
	}
	return output;
}

export function cosineTopK(
	query: ArrayLike<number>,
	matrix: ArrayLike<number>[],
	k: number
): CosineTopKMatch[] {
	assertFinite(query);
	const normalizedQuery = l2normalize(query);
	const scored = matrix.map((row, index) => {
		assertFinite(row);
		const normalizedRow = l2normalize(row);
		let score = 0;
		for (let column = 0; column < normalizedQuery.length; column += 1) {
			score += normalizedQuery[column] * normalizedRow[column];
		}
		return { index, score };
	});

	return scored.sort((left, right) => right.score - left.score).slice(0, Math.max(k, 0));
}
