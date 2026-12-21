import { describe, expect, it } from 'vitest';
import zlib from 'node:zlib';
import promptDecode from '$lib/ExtractPrompt';

// --- synthetic image builders ------------------------------------------------
// The extractor walks chunk structure and ignores CRCs, so minimal synthetic
// files are enough to exercise the parsing paths.

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Buffers from concat may share a pool; promptDecode needs the exact slice.
function ab(buf: Buffer): ArrayBuffer {
	return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function chunk(type: string, data: Buffer): Buffer {
	const len = Buffer.alloc(4);
	len.writeUInt32BE(data.length);
	return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]);
}

function png(chunks: Buffer[]): Buffer {
	return Buffer.concat([PNG_SIGNATURE, ...chunks, chunk('IEND', Buffer.alloc(0))]);
}

function textChunk(keyword: string, text: string): Buffer {
	return chunk(
		'tEXt',
		Buffer.concat([
			Buffer.from(keyword, 'ascii'),
			Buffer.from([0]),
			Buffer.from(text, 'utf8')
		])
	);
}

function zTxtChunk(keyword: string, text: string): Buffer {
	return chunk(
		'zTXt',
		Buffer.concat([
			Buffer.from(keyword, 'ascii'),
			Buffer.from([0]), // keyword terminator
			Buffer.from([0]), // compression method (always 0)
			zlib.deflateSync(Buffer.from(text, 'utf8'))
		])
	);
}

function itXtChunk(keyword: string, text: string, compressed: boolean): Buffer {
	const body = compressed
		? zlib.deflateSync(Buffer.from(text, 'utf8'))
		: Buffer.from(text, 'utf8');
	return chunk(
		'iTXt',
		Buffer.concat([
			Buffer.from(keyword, 'ascii'),
			Buffer.from([0]), // keyword terminator
			Buffer.from([compressed ? 1 : 0]), // compression flag
			Buffer.from([0]), // compression method
			Buffer.from([0]), // lang tag terminator (empty)
			Buffer.from([0]), // translated keyword terminator (empty)
			body
		])
	);
}

const A1111_TEXT =
	'masterpiece, best quality, 1girl, long hair Negative prompt: lowres, blurry Steps: 28, Sampler: DPM++ 2M, CFG scale: 7';

const COMFY_API_PROMPT = JSON.stringify({
	'1': { class_type: 'KSampler', inputs: { positive: ['2', 0], negative: ['3', 0], steps: 28 } },
	'2': { class_type: 'CLIPTextEncode', inputs: { text: 'masterpiece, 1girl' } },
	'3': { class_type: 'CLIPTextEncode', inputs: { text: 'lowres, blurry' } }
});

/**
 * Build a little-endian TIFF with a UserComment (0x9286, "UNICODE" UTF-16LE).
 * place='subifd' puts it in the Exif sub-IFD (via 0x8769 from IFD0), the
 * standard layout; place='ifd0' writes the tag directly in IFD0, which some
 * writers (and WebP encoders) do.
 */
function tiffWithUserComment(comment: string, place: 'subifd' | 'ifd0'): Buffer {
	const textBytes = Buffer.from(comment, 'utf16le');
	const valueData = Buffer.concat([Buffer.from('UNICODE\0', 'ascii'), textBytes]);
	const count = 8 + textBytes.length;

	const header = Buffer.alloc(8);
	header.write('II', 0, 'ascii');
	header.writeUInt16LE(42, 2);
	header.writeUInt32LE(8, 4); // IFD0 at offset 8

	if (place === 'subifd') {
		// IFD0 @8 (18 bytes incl. next pointer) -> Exif IFD @26 (18 bytes) -> value @44
		const ifd0 = Buffer.alloc(18);
		ifd0.writeUInt16LE(1, 0);
		ifd0.writeUInt16LE(0x8769, 2);
		ifd0.writeUInt16LE(4, 4); // LONG
		ifd0.writeUInt32LE(1, 6);
		ifd0.writeUInt32LE(26, 10); // Exif sub-IFD offset
		const exifIfd = Buffer.alloc(18);
		exifIfd.writeUInt16LE(1, 0);
		exifIfd.writeUInt16LE(0x9286, 2);
		exifIfd.writeUInt16LE(2, 4); // ASCII
		exifIfd.writeUInt32LE(count, 6);
		exifIfd.writeUInt32LE(44, 10); // value offset
		return Buffer.concat([header, ifd0, exifIfd, valueData]);
	}

	// IFD0 @8 (18 bytes incl. next pointer) -> value @26
	const ifd0 = Buffer.alloc(18);
	ifd0.writeUInt16LE(1, 0);
	ifd0.writeUInt16LE(0x9286, 2);
	ifd0.writeUInt16LE(2, 4);
	ifd0.writeUInt32LE(count, 6);
	ifd0.writeUInt32LE(26, 10);
	return Buffer.concat([header, ifd0, valueData]);
}

function sizeLE(n: number): Buffer {
	const b = Buffer.alloc(4);
	b.writeUIntLE(n, 0, 3);
	return b;
}

function webpWithExif(tiff: Buffer): Buffer {
	const payload = Buffer.concat([Buffer.from('EXIF', 'ascii'), sizeLE(tiff.length), tiff]);
	const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), payload]);
	return Buffer.concat([Buffer.from('RIFF', 'ascii'), sizeLE(body.length), body]);
}

function jpegWithCom(text: string): Buffer {
	const textBytes = Buffer.from(text, 'utf8');
	const seg = Buffer.alloc(2 + textBytes.length);
	seg.writeUInt16BE(seg.length + 2, 0); // length includes itself, excludes marker
	textBytes.copy(seg, 2);
	return Buffer.concat([
		Buffer.from([0xff, 0xd8]), // SOI
		Buffer.from([0xff, 0xfe]), // COM marker
		seg,
		Buffer.from([0xff, 0xd9]) // EOI
	]);
}

const inflateOption = { inflate: (bytes: Uint8Array) => new Uint8Array(zlib.inflateSync(bytes)) };

// --- tests -------------------------------------------------------------------

describe('promptDecode', () => {
	it('extracts A1111 parameters from a PNG tEXt chunk', () => {
		const result = promptDecode(ab(png([textChunk('parameters', A1111_TEXT)])));
		expect(result?.source).toBe('a1111');
		expect(result?.positive).toContain('masterpiece');
		expect(result?.negative).toContain('lowres');
		expect(result?.metadata.some((m) => m.includes('Steps: 28'))).toBe(true);
	});

	it('extracts ComfyUI prompts from an API-format prompt chunk', () => {
		const result = promptDecode(ab(png([textChunk('prompt', COMFY_API_PROMPT)])));
		expect(result?.source).toBe('comfyui');
		expect(result?.positive).toEqual(['masterpiece', '1girl']);
		expect(result?.negative).toEqual(['lowres', 'blurry']);
	});

	it('extracts A1111 text from a zTXt chunk when inflate is provided', () => {
		const result = promptDecode(ab(png([zTxtChunk('parameters', A1111_TEXT)])), inflateOption);
		expect(result?.source).toBe('a1111');
		expect(result?.positive).toContain('masterpiece');
	});

	it('skips zTXt chunks without an inflate implementation (browser-safe)', () => {
		expect(promptDecode(ab(png([zTxtChunk('parameters', A1111_TEXT)])))).toBeNull();
	});

	it('extracts compressed iTXt chunks when inflate is provided', () => {
		const result = promptDecode(ab(png([itXtChunk('parameters', A1111_TEXT, true)])), inflateOption);
		expect(result?.source).toBe('a1111');
		expect(result?.negative).toContain('blurry');
	});

	it('extracts A1111 text from a JPEG COM segment', () => {
		const result = promptDecode(ab(jpegWithCom(A1111_TEXT)));
		expect(result?.source).toBe('a1111');
		expect(result?.positive).toContain('long hair');
	});

	it('extracts UserComment from the Exif sub-IFD of a WebP EXIF chunk', () => {
		const result = promptDecode(ab(webpWithExif(tiffWithUserComment(A1111_TEXT, 'subifd'))));
		expect(result?.source).toBe('a1111');
		expect(result?.positive).toContain('masterpiece');
		expect(result?.negative).toContain('lowres');
	});

	it('extracts UserComment written directly in IFD0 of a WebP', () => {
		const result = promptDecode(ab(webpWithExif(tiffWithUserComment(A1111_TEXT, 'ifd0'))));
		expect(result?.source).toBe('a1111');
		expect(result?.positive).toContain('best quality');
	});

	it('returns null for a WebP without an EXIF chunk', () => {
		const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), Buffer.from('VP8L....')]);
		const file = Buffer.concat([Buffer.from('RIFF', 'ascii'), sizeLE(body.length), body]);
		expect(promptDecode(ab(file))).toBeNull();
	});

	it('returns null for unsupported formats', () => {
		expect(promptDecode(ab(Buffer.from('GIF89a....')))).toBeNull();
	});
});