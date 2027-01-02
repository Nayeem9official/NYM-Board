import { readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

const TARGET_PATHS = ['vite.config.js', 'public/sw.js', 'src', 'worker', 'tests', 'scripts'];
const JS_EXTENSIONS = new Set(['.js', '.mjs']);

function collectFiles(entryPath, results) {
  let stats;
  try {
    stats = statSync(entryPath);
  } catch {
    return;
  }

  if (stats.isFile()) {
    if (JS_EXTENSIONS.has(path.extname(entryPath))) {
      results.push(entryPath);
    }
    return;
  }

  if (stats.isDirectory()) {
    for (const child of readdirSync(entryPath)) {
      if (child === 'node_modules' || child === 'dist' || child === '.git') {
        continue;
      }
      collectFiles(path.join(entryPath, child), results);
    }
  }
}

const files = [];
for (const target of TARGET_PATHS) {
  collectFiles(target, files);
}

if (files.length === 0) {
  console.log('No JavaScript files found to validate.');
  process.exit(0);
}

let failed = 0;
for (const file of files.sort()) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (error) {
    failed += 1;
    console.error(`Syntax error in ${file}:`);
    console.error(error.stderr?.toString() || error.message);
  }
}

if (failed > 0) {
  process.exit(1);
}

console.log(`Checked ${files.length} JavaScript modules with no syntax errors.`);
