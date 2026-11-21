// Backfill 720 px webp previews for the grid views.
//
// Generates `preview/<uploadDate>_prev.webp` from each image's original and
// records the path on the doc as `previewPath`. Deliberately a separate script
// rather than request-time work: `/preview/[imageName]` only serves files, so a
// grid that asks for a preview which was never generated gets a 404 and falls
// back to its thumbnail. Nothing in the app depends on this having run.
//
//   node scripts/backfill-previews.mjs
//   node scripts/backfill-previews.mjs --limit 20 --dry-run
//   node scripts/backfill-previews.mjs --force        # regenerate everything
//
// Measured on 60 mixed images from this library: 148.9 MB originals ->
// 2.23 MB previews (67x smaller), ~67 ms per image, ~25 s for all 371.
import { MongoClient } from 'mongodb';
import sharp from 'sharp';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

const IMAGES_COLLECTION = 'testimages';
const PREVIEW_DIR = 'preview';
const PREVIEW_WIDTH = 720;
const PREVIEW_QUALITY = 80;
const DEFAULT_CONCURRENCY = 4;

const USAGE = `Usage: node scripts/backfill-previews.mjs [options]

Options:
  --uri URI          Mongo connection string (default mongodb://localhost:27017)
  --db NAME          Database name (default bib)
  --root DIR         Directory the image paths are relative to (default .)
  --limit N          Only process N images
  --force            Regenerate previews that already exist
  --dry-run          Report what would be generated, write nothing
  --concurrency N    Parallel conversions (default ${DEFAULT_CONCURRENCY})
  --help             Show this message

Exit codes: 0 all good, 1 some images failed, 2 configuration error.`;

function parseArgs(argv) {
	const options = {
		uri: 'mongodb://localhost:27017',
		db: 'bib',
		root: '.',
		limit: Infinity,
		force: false,
		dryRun: false,
		concurrency: DEFAULT_CONCURRENCY
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = () => {
			const value = argv[++i];
			if (value === undefined) throw new Error(`${arg} needs a value`);
			return value;
		};

		switch (arg) {
			case '--uri':
				options.uri = next();
				break;
			case '--db':
				options.db = next();
				break;
			case '--root':
				options.root = next();
				break;
			case '--limit':
				options.limit = Number(next());
				break;
			case '--concurrency':
				options.concurrency = Math.max(1, Number(next()));
				break;
			case '--force':
				options.force = true;
				break;
			case '--dry-run':
				options.dryRun = true;
				break;
			case '--help':
				console.log(USAGE);
				process.exit(0);
				break;
			default:
				throw new Error(`Unknown option: ${arg}`);
		}
	}

	return options;
}

/** `preview/<uploadDate>_prev.webp` — keep in sync with imagePaths.ts. */
function previewPathFor(uploadDate) {
	return `${PREVIEW_DIR}/${uploadDate}_prev.webp`;
}

function formatBytes(bytes) {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
	return `${(bytes / 1048576).toFixed(1)} MB`;
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	const root = path.resolve(options.root);

	const client = new MongoClient(options.uri);
	await client.connect();
	const collection = client.db(options.db).collection(IMAGES_COLLECTION);

	const filter = options.force
		? { type: 'image' }
		: { type: 'image', $or: [{ previewPath: { $exists: false } }, { previewPath: '' }] };

	const total = await collection.countDocuments(filter);
	const docs = await collection
		.find(filter, {
			projection: { _id: 1, imagePath: 1, uploadDate: 1, previewPath: 1, originalName: 1 }
		})
		.limit(options.limit)
		.toArray();

	console.log(
		`${docs.length} of ${total} image(s) to process${options.dryRun ? ' (dry run)' : ''}`
	);

	if (!options.dryRun) {
		await mkdir(path.join(root, PREVIEW_DIR), { recursive: true });
	}

	let done = 0;
	let skipped = 0;
	let failed = 0;
	let bytesIn = 0;
	let bytesOut = 0;
	const failures = [];
	const started = performance.now();

	const queue = [...docs];

	async function worker() {
		for (;;) {
			const doc = queue.shift();
			if (!doc) return;

			const source = path.join(root, doc.imagePath);
			const target = previewPathFor(doc.uploadDate);

			try {
				const { size } = await stat(source);
				const buffer = await sharp(source)
					.rotate()
					.resize({
						width: PREVIEW_WIDTH,
						height: PREVIEW_WIDTH,
						fit: 'inside',
						withoutEnlargement: true
					})
					.webp({ quality: PREVIEW_QUALITY })
					.toBuffer();

				bytesIn += size;
				bytesOut += buffer.length;

				if (!options.dryRun) {
					await writeFile(path.join(root, target), buffer);
					// Write the file first: the doc must never point at a missing preview.
					await collection.updateOne({ _id: doc._id }, { $set: { previewPath: target } });
				}

				done++;
				if (done % 25 === 0) {
					console.log(`  ${done}/${docs.length} (${formatBytes(bytesOut)} written)`);
				}
			} catch (error) {
				if (error?.code === 'ENOENT') {
					skipped++;
					continue;
				}
				failed++;
				failures.push(`${doc.originalName ?? doc._id}: ${error.message}`);
			}
		}
	}

	await Promise.all(
		Array.from({ length: Math.min(options.concurrency, docs.length || 1) }, () => worker())
	);

	await client.close();

	const seconds = ((performance.now() - started) / 1000).toFixed(1);
	console.log('');
	console.log(`generated: ${done}   skipped (missing source): ${skipped}   failed: ${failed}`);
	console.log(`source: ${formatBytes(bytesIn)}   previews: ${formatBytes(bytesOut)}   ${seconds}s`);
	if (options.dryRun) console.log('dry run: nothing was written and no doc was updated');
	if (failures.length) {
		console.log('\nfailures:');
		for (const failure of failures.slice(0, 20)) console.log(`  ${failure}`);
		if (failures.length > 20) console.log(`  ... and ${failures.length - 20} more`);
	}

	process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
	console.error(error.message);
	process.exit(2);
});
