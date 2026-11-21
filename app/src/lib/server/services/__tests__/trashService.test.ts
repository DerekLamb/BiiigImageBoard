import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

const deleteImage = vi.fn(async (_id: string) => ({ success: true }));
const addImage = vi.fn(async (_doc: unknown) => ({ success: true, id: 'x' }));

vi.mock('$lib/server/models/imageModel', () => ({
	ImageModel: {
		deleteImage: (id: string) => deleteImage(id),
		addImage: (doc: unknown) => addImage(doc)
	}
}));

// Imported after the mock so the service picks up the mocked ImageModel.
const { TrashService } = await import('../trashService');

const doc = {
	_id: 'abc123',
	type: 'image' as const,
	originalName: 'cat.png',
	sanitizedFilename: '1786767519495.png',
	imagePath: 'images/1786767519495.png',
	thumbnailPath: 'thumb/1786767519495_thmb.webp',
	uploadDate: '1786767519495',
	tags: ['cat'],
	embPrompt: { source: 'a1111' as const, positive: 'cat', negative: '', metadata: {}, raw: '' }
};

let root: string;
let service: InstanceType<typeof TrashService>;

async function write(relativePath: string, contents = 'bytes') {
	const target = path.join(root, relativePath);
	await fs.mkdir(path.dirname(target), { recursive: true });
	await fs.writeFile(target, contents);
}

async function exists(relativePath: string) {
	try {
		await fs.access(path.join(root, relativePath));
		return true;
	} catch {
		return false;
	}
}

beforeEach(async () => {
	root = await fs.mkdtemp(path.join(os.tmpdir(), 'trash-test-'));
	service = new TrashService(root);
	deleteImage.mockClear();
	addImage.mockClear();
});

afterEach(async () => {
	await fs.rm(root, { recursive: true, force: true });
});

describe('trashService', () => {
	it('moves image, thumbnail and preview into trash/<id> and removes the doc', async () => {
		await write(doc.imagePath);
		await write(doc.thumbnailPath);
		await write('preview/1786767519495_prev.webp');

		const result = await service.trashImage(doc as never);

		expect(result.success).toBe(true);
		expect(deleteImage).toHaveBeenCalledWith('abc123');
		expect(await exists('images/1786767519495.png')).toBe(false);
		expect(await exists('thumb/1786767519495_thmb.webp')).toBe(false);
		expect(await exists('preview/1786767519495_prev.webp')).toBe(false);
		expect(await exists('trash/abc123/image.png')).toBe(true);
		expect(await exists('trash/abc123/thumb.webp')).toBe(true);
		expect(await exists('trash/abc123/preview.webp')).toBe(true);

		const record = JSON.parse(
			await fs.readFile(path.join(root, 'trash/abc123/record.json'), 'utf8')
		);
		expect(record.imagePath).toBe(doc.imagePath);
		expect(record.doc.embPrompt.positive).toBe('cat');
	});

	it('still deletes when the image file is already missing', async () => {
		const result = await service.trashImage(doc as never);

		expect(result.success).toBe(true);
		expect(deleteImage).toHaveBeenCalled();
	});

	it('restores files to their original paths and re-inserts the doc', async () => {
		await write(doc.imagePath);
		await write(doc.thumbnailPath);
		await service.trashImage(doc as never);

		const result = await service.restoreImage('abc123');

		expect(result.success).toBe(true);
		expect(addImage).toHaveBeenCalledWith(expect.objectContaining({ _id: 'abc123' }));
		expect(await exists(doc.imagePath)).toBe(true);
		expect(await exists(doc.thumbnailPath)).toBe(true);
		expect(await exists('trash/abc123')).toBe(false);
	});

	it('rolls the files back when the doc cannot be removed', async () => {
		await write(doc.imagePath);
		deleteImage.mockResolvedValueOnce({ success: false });

		const result = await service.trashImage(doc as never);

		expect(result.success).toBe(false);
		expect(await exists(doc.imagePath)).toBe(true);
		expect(await exists('trash/abc123')).toBe(false);
	});

	it('refuses unsafe ids instead of building a path from them', async () => {
		const result = await service.trashImage({ ...doc, _id: '../../etc/passwd' } as never);

		expect(result.success).toBe(false);
		expect(result.message).toContain('unsafe id');
	});

	it('purges only entries older than the cutoff', async () => {
		await write(doc.imagePath);
		await service.trashImage(doc as never);
		await write('trash/old1/image.png');
		await fs.writeFile(
			path.join(root, 'trash/old1/record.json'),
			JSON.stringify({ ...doc, id: 'old1', deletedAt: '2000-01-01T00:00:00.000Z' })
		);

		const { purged } = await service.purge(7);

		expect(purged).toBe(1);
		expect(await exists('trash/old1')).toBe(false);
		expect(await exists('trash/abc123')).toBe(true);
	});
});
