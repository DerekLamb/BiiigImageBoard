// Bundle the TypeScript prompt extractor + searchTerms helper into CommonJS
// under scripts/.compiled/ so scripts/backfill-prompts.mjs can run the exact
// extraction code the app uses, without the SvelteKit toolchain.
//
// The compiled output is gitignored; run via "npm run bundle:extractor" (or
// "npm run backfill:prompts", which bundles first). The Docker image build
// runs this too so ops can backfill inside the container.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'scripts', '.compiled');

execFileSync(
	path.join(root, 'node_modules', '.bin', 'tsc'),
	[
		'src/lib/ExtractPrompt.ts',
		'src/lib/searchTerms.ts',
		'--outDir',
		'scripts/.compiled',
		'--module',
		'commonjs',
		'--target',
		'es2022',
		'--moduleResolution',
		'node',
		'--skipLibCheck',
		'--strict'
	],
	{ cwd: root, stdio: 'inherit' }
);

// The app package is ESM ("type": "module"); tsc emits CommonJS here, so mark
// this directory as CommonJS or Node refuses to load the output.
fs.writeFileSync(path.join(outDir, 'package.json'), '{ "type": "commonjs" }\n');

console.log('bundle:extractor: compiled ExtractPrompt + searchTerms ->', path.relative(root, outDir));