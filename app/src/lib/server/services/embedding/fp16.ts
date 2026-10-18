function decodeHalf(value: number): number {
	const sign = (value & 0x8000) !== 0 ? -1 : 1;
	const exponent = (value >> 10) & 0x1f;
	const fraction = value & 0x03ff;

	if (exponent === 0) {
		if (fraction === 0) return sign * 0;
		return sign * 2 ** -14 * (fraction / 1024);
	}

	if (exponent === 0x1f) {
		if (fraction === 0) return sign * Number.POSITIVE_INFINITY;
		return Number.NaN;
	}

	return sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}

function encodeHalf(value: number): number {
	if (Number.isNaN(value)) return 0x7e00;
	if (value === Number.POSITIVE_INFINITY) return 0x7c00;
	if (value === Number.NEGATIVE_INFINITY) return 0xfc00;

	const floatView = new Float32Array(1);
	const intView = new Uint32Array(floatView.buffer);
	floatView[0] = value;
	const bits = intView[0] ?? 0;
	const sign = (bits >>> 16) & 0x8000;
	const exponent = ((bits >>> 23) & 0xff) - 127 + 15;
	const mantissa = bits & 0x7fffff;

	if (exponent <= 0) {
		if (exponent < -10) return sign;
		const subnormalMantissa = (mantissa | 0x800000) >> (1 - exponent);
		return sign | ((subnormalMantissa + 0x1000) >> 13);
	}

	if (exponent >= 0x1f) {
		return sign | 0x7c00;
	}

	return sign | (exponent << 10) | ((mantissa + 0x1000) >> 13);
}

export function decodeFp16(buffer: Buffer): Float32Array {
	if (buffer.length % 2 !== 0) {
		throw new Error('FP16 payload length must be even');
	}

	const values = new Float32Array(buffer.length / 2);
	for (let index = 0; index < values.length; index += 1) {
		values[index] = decodeHalf(buffer.readUInt16LE(index * 2));
	}
	return values;
}

export function encodeFp16(values: Float32Array): Buffer {
	const buffer = Buffer.allocUnsafe(values.length * 2);
	for (let index = 0; index < values.length; index += 1) {
		buffer.writeUInt16LE(encodeHalf(values[index] ?? 0), index * 2);
	}
	return buffer;
}
