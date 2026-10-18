// Thin CLI: import a GPU-built vector bundle into prod Mongo. Node remains the
// sole Mongo writer. Self-contained (raw `mongodb` driver only) so it runs
// without the SvelteKit build; the testable import logic and registry
// validation live in src/lib/server/services/embedding/bundleImport.ts.
//
//   node scripts/import-embedding-bundle.mjs \
//     --bundle /tmp/embedding-bundle.jsonl.gz \
//     --uri mongodb://127.0.0.1:27017 --db bib \
//     --images-dir ./images --model-key embeddinggemma-2_vis280_d768
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createGunzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import path from 'node:path';
import process from 'node:process';
import { Binary, MongoClient, ObjectId } from 'mongodb';

const BUNDLE_FORMAT_VERSION = 1;
const BATCH_SIZE = 256;
const DEFAULT_MODEL_KEY = 'embeddinggemma-2_vis280_d768';
const IMAGES_COLLECTION = 'testimages';
const EMBEDDINGS_COLLECTION = 'embeddings';

const USAGE = `Usage: node scripts/import-embedding-bundle.mjs --bundle FILE.jsonl.gz [options]

Options:
  --bundle FILE       gzip JSONL bundle produced by the GPU builder (required)
  --uri URI           MongoDB URI (default: $MONGODB_URI or mongodb://localhost:27017)
  --db NAME           database name (default: $MONGODB_DB or "bib")
  --images-dir DIR    directory holding the real image files (default: images)
  --model-key KEY     required model_key; must match the bundle manifest
  -h, --help          show this help`;

function parseArgs(argv) {
	const args = {
		bundle: undefined,
		uri: process.env.MONGODB_URI || 'mongodb://localhost:27017',
		db: process.env.MONGODB_DB || 'bib',
		imagesDir: 'images',
		modelKey: process.env.EMBEDDING_DEFAULT_MODEL || DEFAULT_MODEL_KEY,
		help: false
	};
	for (let i = 0; i < argv.length; i += 1) {
		const flag = argv[i];
		const takeValue = () => {
			const value = argv[i + 1];
			if (value === undefined || value.startsWith('--')) {
				throw new Error(`missing value for ${flag}`);
			}
			i += 1;
			return value;
		};
		switch (flag) {
			case '--bundle':
				args.bundle = takeValue();
				break;
			case '--uri':
				args.uri = takeValue();
				break;
			case '--db':
				args.db = takeValue();
				break;
			case '--images-dir':
				args.imagesDir = takeValue();
				break;
			case '--model-key':
				args.modelKey = takeValue();
				break;
			case '--help':
			case '-h':
				args.help = true;
				break;
			default:
				throw new Error(`unknown argument: ${flag}`);
		}
	}
	return args;
}

function validateManifest(record, args) {
	if (!record || record.type !== 'manifest') {
		throw new Error('bundle must start with a manifest line ({"type":"manifest",...})');
	}
	if (record.format_version !== BUNDLE_FORMAT_VERSION) {
		throw new Error(
			`unsupported bundle format_version ${record.format_version}; expected ${BUNDLE_FORMAT_VERSION}`
		);
	}
	if (typeof record.model_key !== 'string' || record.model_key.length === 0) {
		throw new Error('manifest model_key is missing');
	}
	if (record.model_key !== args.modelKey) {
		throw new Error(
			`bundle model_key "${record.model_key}" does not match --model-key "${args.modelKey}"`
		);
	}
	if (!Number.isInteger(record.dim) || record.dim <= 0) {
		throw new Error(`manifest dim must be a positive integer, got ${record.dim}`);
	}
	return record;
}

/** Real prod file for a row: images-dir + the DB imagePath basename. */
function resolveImagePath(imagesDir, image, row) {
	const stored =
		typeof image.imagePath === 'string' && image.imagePath.length > 0
			? image.imagePath
			: row.filename;
	return path.join(imagesDir, path.basename(stored));
}

async function* readLines(bundlePath) {
	const stream = createReadStream(bundlePath).pipe(createGunzip());
	const lines = createInterface({ input: stream, crlfDelay: Infinity });
	for await (const line of lines) {
		yield line;
	}
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	if (args.help) {
		console.log(USAGE);
		return;
	}
	if (!args.bundle) {
		console.error(USAGE);
		throw new Error('--bundle is required');
	}

	const client = new MongoClient(args.uri);
	await client.connect();
	try {
		const db = client.db(args.db);
		const imagesCollection = db.collection(IMAGES_COLLECTION);
		const embeddingsCollection = db.collection(EMBEDDINGS_COLLECTION);

		// Load every image row once, keyed by uploadDate, instead of querying
		// per bundle row.
		const imageRows = await imagesCollection
			.find({}, { projection: { _id: 1, uploadDate: 1, imagePath: 1 } })
			.toArray();
		const byUploadDate = new Map();
		for (const image of imageRows) {
			if (image.uploadDate !== undefined && image.uploadDate !== null) {
				byUploadDate.set(String(image.uploadDate), image);
			}
		}
		console.log(`loaded ${byUploadDate.size} image rows from ${args.db}.${IMAGES_COLLECTION}`);

		let manifest = null;
		let imported = 0;
		let missing = 0;
		let failed = 0;
		let pending = [];

		const flush = async () => {
			if (pending.length === 0) return;
			const batch = pending;
			pending = [];
			await embeddingsCollection.bulkWrite(
				batch.map((record) => ({
					updateOne: {
						filter: { imageId: record.imageId, modelKey: record.modelKey },
						update: {
							$set: {
								dim: record.dim,
								vector: record.vector,
								sourceMtimeMs: record.sourceMtimeMs,
								sourceSize: record.sourceSize,
								updatedAt: record.updatedAt
							},
							$setOnInsert: { _id: new ObjectId() }
						},
						upsert: true
					}
				}))
			);
			imported += batch.length;
		};

		for await (const line of readLines(args.bundle)) {
			const trimmed = line.trim();
			if (trimmed.length === 0) continue;

			let record;
			try {
				record = JSON.parse(trimmed);
			} catch {
				throw new Error('bundle contains invalid JSON');
			}

			if (manifest === null) {
				manifest = validateManifest(record, args);
				continue;
			}

			if (!record || record.type !== 'row') {
				failed += 1;
				continue;
			}

			const image = byUploadDate.get(String(record.uploadDate));
			if (!image) {
				missing += 1;
				continue;
			}

			const vector = Buffer.from(String(record.vector), 'base64');
			if (vector.length !== manifest.dim * 2) {
				failed += 1;
				continue;
			}

			let fileStats;
			try {
				fileStats = await stat(resolveImagePath(args.imagesDir, image, record));
			} catch {
				failed += 1;
				continue;
			}

			pending.push({
				imageId: String(image._id),
				modelKey: manifest.model_key,
				dim: manifest.dim,
				vector: new Binary(vector),
				sourceMtimeMs: fileStats.mtimeMs,
				sourceSize: fileStats.size,
				updatedAt: new Date().toISOString()
			});
			if (pending.length >= BATCH_SIZE) {
				await flush();
			}
		}

		if (manifest === null) {
			throw new Error('bundle is empty: no manifest line found');
		}
		await flush();

		console.log(
			`imported ${imported}, missing ${missing}, failed ${failed} ` +
				`(model_key=${manifest.model_key}, dim=${manifest.dim}, ` +
				`dtype=${manifest.dtype}, device=${manifest.device})`
		);
		console.log(
			`bundle: ${manifest.count} rows, model=${manifest.model_name}@${manifest.model_revision}, created ${manifest.created_at}`
		);
	} finally {
		await client.close();
	}
}

main().catch((error) => {
	console.error(`import failed: ${error.message}`);
	process.exitCode = 1;
});
