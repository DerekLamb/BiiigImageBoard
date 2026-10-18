import { describe, expect, it } from 'vitest';

import fixture from './fixtures/fp16.fixture.json';
import { decodeFp16, encodeFp16 } from '../fp16';

describe('fp16 helpers', () => {
	it('decodes the Python-generated fixture payload', () => {
		const decoded = decodeFp16(Buffer.from(fixture.base64, 'base64'));
		expect(Array.from(decoded)).toEqual(fixture.expectedFloat32);
	});

	it('roundtrips Float32Array values through fp16 buffers', () => {
		const values = new Float32Array([0, 1, -2.5, 0.333251953125]);
		const roundtrip = decodeFp16(encodeFp16(values));
		expect(Array.from(roundtrip)).toEqual(Array.from(values));
	});
});
