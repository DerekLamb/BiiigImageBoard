// Backfill the materialized `searchTerms` field on image documents.
//
// The app populates `searchTerms` on new/updated images (see
// src/lib/searchTerms.ts) and uses its multikey index for tag/prompt search.
// Run this once after deploying that change so existing images are searchable
// without full-collection regex scans.
//
//   node scripts/backfill-search-terms.mjs
//   node scripts/backfill-search-terms.mjs --dry-run --limit 100
//   MONGODB_URI=mongodb://biiig-image-db:27017 node scripts/backfill-search-terms.mjs
//
// The CLI is self-contained (raw mongodb driver, no SvelteKit build) and
// idempotent: unchanged documents are skipped unless --force is passed.
import { MongoClient } from 'mongodb';
import process from 'node:process';

const IMAGES_COLLECTION = 'testimages';
const DEFAULT_BATCH_SIZE = 500;

const USAGE = `Usage: node scripts/backfill-search-terms.mjs [options]

Options:
  --uri URI          Mongo connection string (default: $MONGODB_URI or mongodb://localhost:27017)
  --db NAME          Database name (default: $MONGODB_DB or "bib")
  --limit N          Only inspect N images
  --batch-size N     Bulk write batch size (default ${DEFAULT_BATCH_SIZE})
  --force            Rewrite searchTerms even when unchanged
  --dry-run          Report what would change, write nothing
  --help             Show this message

Exit codes: 0 success, 2 configuration/connection error.`;

function parseArgs(argv) {
	const options = {
		uri: process.env.MONGODB_URI || 'mongodb://localhost:27017',
		db: process.env.MONGODB_DB || 'bib',
		limit: Infinity,
		batchSize: DEFAULT_BATCH_SIZE,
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

// Keep in sync with normalizeSearchTerm/buildSearchTerms in
// src/lib/searchQuery.ts and src/lib/searchTerms.ts.
function normalizeSearchTerm(value) {
	if (typeof value !== 'string') return '';
	return value
		.trim()
		.toLowerCase()
		.split(/[\s_-]+/)
		.filter((part) => part.length > 0)
		.join(' ');
}

function addEntry(terms, raw) {
	if (typeof raw !== 'string') return;
	const normalized = normalizeSearchTerm(raw);
	if (!normalized) return;
	terms.add(normalized);
	for (const word of normalized.split(' ')) {
		if (word) terms.add(word);
	}
}

function addEntries(terms, value) {
	if (Array.isArray(value)) {
		for (const item of value) addEntry(terms, item);
		return;
	}
	addEntry(terms, value);
}

function buildSearchTerms(doc) {
	const terms = new Set();
	addEntries(terms, doc.tags);
	addEntries(terms, doc.embPrompt?.positive);
	return [...terms];
}

function sameTermList(existing, computed) {
	if (!Array.isArray(existing) || existing.length !== computed.length) return false;
	return existing.every((value, index) => value === computed[index]);
}

async function main() {
	const options = parseArgs(process.argv.slice(2));
	if (options.help) {
		console.log(USAGE);
		return;
	}

	const client = new MongoClient(options.uri);
	await client.connect();
	const collection = client.db(options.db).collection(IMAGES_COLLECTION);

	const total = await collection.estimatedDocumentCount();
	const cursor = collection.find(
		{},
		{
			projection: {
				_id: 1,
				tags: 1,
				'embPrompt.positive': 1,
				searchTerms: 1
			}
		}
	);
	if (Number.isFinite(options.limit)) {
		cursor.limit(options.limit);
	}

	let inspected = 0;
	let changed = 0;
	let skipped = 0;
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
		const searchTerms = buildSearchTerms(doc);
		if (!options.force && sameTermList(doc.searchTerms, searchTerms)) {
			skipped++;
		} else {
			changed++;
			batch.push({
				updateOne: {
					filter: { _id: doc._id },
					update: { $set: { searchTerms } }
				}
			});
			if (batch.length >= options.batchSize) {
				await flush();
			}
		}

		if (inspected % 5000 === 0) {
			console.log(`  inspected ${inspected} (changed ${changed})`);
		}
	}
	await flush();

	if (!options.dryRun) {
		await collection.createIndex({ searchTerms: 1, uploadDate: -1 });
	}

	await client.close();

	const seconds = ((performance.now() - started) / 1000).toFixed(1);
	console.log(
		`inspected: ${inspected} of ~${total}   updated: ${changed}   unchanged: ${skipped}   ${seconds}s` +
			(options.dryRun ? ' (dry run: nothing written)' : '')
	);
}

main()
	.then(() => process.exit(0))
	.catch((error) => {
		console.error(error.message);
		process.exit(2);
	});
