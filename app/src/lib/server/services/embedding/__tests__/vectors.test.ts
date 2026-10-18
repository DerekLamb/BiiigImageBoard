import { describe, expect, it } from 'vitest';

import { assertFinite, cosineTopK, l2normalize } from '../vectors';

describe('embedding vectors', () => {
	it('normalizes a vector to unit length', () => {
		const normalized = l2normalize(new Float32Array([3, 4]));
		expect(Array.from(normalized)).toEqual([0.6000000238418579, 0.800000011920929]);
	});

	it('rejects non-finite values', () => {
		expect(() => assertFinite(new Float32Array([1, Number.NaN]))).toThrow(
			'Vector contains a non-finite value at index 1'
		);
	});

	it('returns the top cosine matches in descending score order', () => {
		const matches = cosineTopK(
			new Float32Array([1, 0]),
			[new Float32Array([1, 0]), new Float32Array([0, 1]), new Float32Array([0.5, 0.5])],
			2
		);

		expect(matches[0]).toEqual({ index: 0, score: 1 });
		expect(matches[1]?.index).toBe(2);
		expect(matches[1]?.score).toBeCloseTo(0.7071068, 6);
	});
});
