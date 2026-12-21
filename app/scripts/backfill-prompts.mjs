// Backfill `embPrompt` (and matching `searchTerms`) for images whose files
// carry generation metadata (ComfyUI / A1111 / civitai / sui / WebP EXIF)
// that was never extracted into the database.
//
// The image processor only looks at the newest `limit` images missing
// embPrompt on each run, so a head of unextractable files (no metadata, or
// formats the extractor skipped) can starve everything behind it. This script
// walks every image once, extracts what it can with the *same* code the app
// runs at upload time (src/lib/ExtractPrompt.ts, compiled via
// `npm run bundle:extractor`), and stamps a terminal `promptScan` marker on
// files with nothing to extract so the processor queue stays unblocked.
//
//   npm run backfill:prompts                       # full pass
//   node scripts/backfill-prompts.mjs --dry-run --limit 500
//   MONGODB_URI=mongodb://biiig-image-db:27017 node scripts/backfill-prompts.mjs
//
// The CLI is self-contained (raw mongodb driver, no SvelteKit build) and
// idempotent: documents are selected by "missing embPrompt AND never
// scanned", so reruns only pick up new work. --force rescans documents that
// already carry a promptScan marker (e.g. a file was replaced on disk).
import { MongoClient } from 'mongodb';
import process from 'node:process';
import zlib from 'node:zlib';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));

const USAGE = `Usage: node scripts/backfill-prompts.mjs [options]

Options:
  --uri URI          Mongo connection string (default: $MONGODB_URI or mongodb://localhost:27017)
  --db NAME          Database name (default: $MONGODB_DB or "bib")
  --limit N          Only inspect N images
  --batch-size N     Bulk write batch size (default 200)
  --force            Rescan documents that already have a promptScan marker
  --dry-run          Report what would change, write nothing
  --help             Show this message

Requires the compiled extractor: run "npm run bundle:extractor" first
(the "backfill:prompts" npm script does this automatically).

Exit codes: 0 success, 2 configuration/connection error.`;

function parseArgs(argv) {
	const options = {
		uri: process.env.MONGODB_URI || 'mongodb://localhost:27017',
		db: process.env.MONGODB_DB || 'bib',
		limit: Infinity,
		batchSize: 200,
		force: false,
		dryRun: false,
		help: false
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		const next = () => {
			const value = argv[++i];
			if (value === undefined || value.startsWith('--')) {
				throw new Error(`${arg} needs a value`);
			}
			return value;
		};

		switch (arg) {
			case '--uri':
				options.uri = next();
				break;
			case '--db':
				options.db = next();
				break;
			case '--limit':
				options.limit = Math.max(0, Number(next()));
				break;
			case '--batch-size':
				options.batchSize = Math.max(1, Math.floor(Number(next())));
				break;
			case '--force':
				options.force = true;
				break;
			case '--dry-run':
				options.dryRun = true;
				break;
			case '--help':
				options.help = true;
				break;
			default:
				throw new Error(`Unknown option: ${arg}`);
		}
	}

	return options;
}

function loadExtractor() {
	try {
		const ep = require(path.join(scriptDir, '.compiled', 'ExtractPrompt.js'));
		const st = require(path.join(scriptDir, '.compiled', 'searchTerms.js'));
		return { promptDecode: ep.default, buildSearchTerms: st.buildSearchTerms };
	} catch (error) {
		console.error(
			'Compiled extractor not found. Run "npm run bundle:extractor" first (or use "npm run backfill:prompts").'
		);
		throw error;
	}
}

// zlib inflate for compressed PNG text chunks (zTXt / compressed iTXt).
// A corrupt chunk decompresses to nothing rather than aborting the pass.
function makeInflate() {
	return (bytes) => {
		try {
			return new Uint8Array(zlib.inflateSync(bytes));
		} catch {
			return new Uint8Array(0);
		}
	};
}

// Resolve an imagePath relative to the working directory the same way the
// app's FileModel does ('images/x.png' or './images/x.png' under cwd).
function resolveImagePath(imagePath) {
	const raw = String(imagePath || '');
	if (!raw) return null;
	if (path.isAbsolute(raw)) return raw;
	return path.resolve(process.cwd(), raw);
}

function toArrayBuffer(buf) {
	return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	if (options.help) {
		console.log(USAGE);
		return;
	}

	const { promptDecode, buildSearchTerms } = loadExtractor();
	const inflate = makeInflate();

	const client = new MongoClient(options.uri);
	await client.connect();
	const collection = client.db(options.db).collection('testimages');

	const total = await collection.estimatedDocumentCount();

	const selector = {
		type: 'image',
		$or: [{ embPrompt: { $exists: false } }, { embPrompt: null }, { embPrompt: [] }]
	};
	if (!options.force) {
		selector.promptScan = { $exists: false };
	}

	const cursor = collection.find(selector, {
		projection: { imagePath: 1, tags: 1, originalName: 1 }
	});
	if (Number.isFinite(options.limit)) {
		cursor.limit(options.limit);
	}

	let inspected = 0;
	let extracted = 0;
	let empty = 0;
	let readFailed = 0;
	const bySource = {};
	let batch = [];
	const started = performance.now();

	const flush = async () => {
		if (batch.length === 0) return;
		if (!options.dryRun) {
			await collection.bulkWrite(batch, { ordered: false });
		}
		batch = [];
	};

	for await (const doc of cursor) {
		inspected++;
		const at = new Date().toISOString();
		const filePath = resolveImagePath(doc.imagePath);

		let promptData = null;
		let readError = null;
		if (filePath) {
			try {
				const buf = await fs.readFile(filePath);
				promptData = promptDecode(toArrayBuffer(buf), { inflate });
			} catch (error) {
				readError = error instanceof Error ? error.message : String(error);
			}
		} else {
			readError = 'no imagePath';
		}

		const hasContent =
			promptData !== null &&
			(promptData.positive.length > 0 || promptData.negative.length > 0);

		if (readError) {
			readFailed++;
			// Terminal marker even for unreadable files so they stop occupying
			// processor queue slots; the error is kept for diagnosis.
			batch.push({
				updateOne: {
					filter: { _id: doc._id },
					update: { $set: { promptScan: { at, found: false, error: readError } } }
				}
			});
		} else if (hasContent) {
			extracted++;
			const source = promptData.source || 'unknown';
			bySource[source] = (bySource[source] || 0) + 1;
			batch.push({
				updateOne: {
					filter: { _id: doc._id },
					update: {
						$set: {
							embPrompt: promptData,
							// Keep the indexed search field in sync with the newly
							// extracted prompt terms (tags terms are preserved).
							searchTerms: buildSearchTerms({ tags: doc.tags, embPrompt: promptData }),
							promptScan: { at, found: true }
						}
					}
				}
			});
		} else {
			empty++;
			batch.push({
				updateOne: {
					filter: { _id: doc._id },
					update: { $set: { promptScan: { at, found: false } } }
				}
			});
		}

		if (batch.length >= options.batchSize) {
			await flush();
		}

		if (inspected % 5000 === 0) {
			console.log(
				`  inspected ${inspected} (extracted ${extracted}, empty ${empty}, unreadable ${readFailed})`
			);
		}
	}
	await flush();

	const seconds = ((performance.now() - started) / 1000).toFixed(1);
	console.log(
		`inspected: ${inspected} of ~${total}   extracted: ${extracted}   ` +
			`no-metadata: ${empty}   unreadable: ${readFailed}   ${seconds}s` +
			(options.dryRun ? ' (dry run: nothing written)' : '')
	);
	if (Object.keys(bySource).length > 0) {
		console.log('extracted by source:', JSON.stringify(bySource));
	}
	if (readFailed > 0) {
		console.log('note: unreadable files were marked promptScan(found:false, error)');
	}

	await client.close();
}

main()
	.then(() => process.exit(0))
	.catch((error) => {
		console.error(error.message);
		process.exit(2);
	});