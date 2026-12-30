// Build-time preflight for the server workspace.
// The server has no compile step (plain ESM), so "building" it means proving
// the files the start command needs are really in this checkout before Render
// moves on to `node server/src/server.js`:
//   1. the entry point the start command runs,
//   2. the data modules that were once swallowed by a .gitignore rule,
//   3. the built dashboard (web/dist/index.html) produced by the web workspace,
//   4. a Node runtime new enough for `node:sqlite`.
// Fails the BUILD with an actionable message instead of failing at START.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url)); // <root>/server/scripts
const serverRoot = path.resolve(here, '..'); // <root>/server
const projectRoot = path.resolve(serverRoot, '..'); // <root>

const required = [
  { label: 'server entry point', file: path.join(serverRoot, 'src', 'server.js') },
  { label: 'token universe data', file: path.join(serverRoot, 'src', 'data', 'universe.js') },
  { label: 'new-listing data', file: path.join(serverRoot, 'src', 'data', 'newListings.js') },
  { label: 'built dashboard', file: path.join(projectRoot, 'web', 'dist', 'index.html') },
];

let failed = false;

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 5)) {
  console.error(
    `[build] Node ${process.versions.node} is too old: node:sqlite needs >= 22.5 (Render: NODE_VERSION=24.24.0).`
  );
  failed = true;
}

const missing = required.filter((r) => !fs.existsSync(r.file));
if (missing.length > 0) {
  failed = true;
  console.error('[build] Missing files the server start command needs:');
  for (const m of missing) {
    console.error(`[build]   - ${m.label}: ${path.relative(projectRoot, m.file)}`);
  }
  if (missing.some((m) => m.label === 'built dashboard')) {
    console.error('[build]   (web/dist comes from the web workspace - run the root build: npm run build)');
  }
}

if (failed) {
  process.exit(1);
}

console.log(
  `[build] server preflight OK - node ${process.versions.node}, entry server/src/server.js, ` +
    `data modules present, web/dist/index.html present`
);
