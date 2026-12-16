#!/usr/bin/env node
// Fast static verification (Node built-ins only): syntax, zero deps, version sync,
// and the local ESM import graph (missing files, cycles, missing named exports).
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = dirname(dirname(fileURLToPath(import.meta.url)));
const rel = (p) => relative(repo, p) || '.';
const errors = [];

const entries = ['claude-roster.mjs', 'claude-roster-hook.mjs', 'claude-roster-statusline.mjs'].map((f) => join(repo, f));
const srcFiles = readdirSync(join(repo, 'src')).filter((f) => f.endsWith('.mjs')).sort().map((f) => join(repo, 'src', f));
const syntaxFiles = [...entries, join(repo, 'scripts', 'check.mjs'), join(repo, 'test', 'cli.test.mjs'), ...srcFiles];

// a) node --check, run in parallel to stay fast.
const syntaxCheck = Promise.all(syntaxFiles.map((file) => new Promise((done) => {
  if (!existsSync(file)) { errors.push(`syntax: missing file ${rel(file)}`); return done(); }
  execFile(process.execPath, ['--check', file], { encoding: 'utf8' }, (err, _out, stderr) => {
    if (err) {
      const detail = String(stderr || err.message).split('\n')
        .filter((line) => line.trim() && !/^\s+at |^Node\.js v/.test(line))
        .map((line) => (line.startsWith(file) ? rel(file) + line.slice(file.length) : line))
        .map((line) => `      ${line}`).join('\n');
      errors.push(`syntax: ${rel(file)}\n${detail}`);
    }
    done();
  });
})));

// b) zero runtime dependencies, c) version sync.
const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
const deps = pkg.dependencies;
const depCount = deps && typeof deps === 'object' ? Object.keys(deps).length : 0;
if (deps !== undefined && (typeof deps !== 'object' || deps === null || Array.isArray(deps) || depCount)) {
  errors.push(`package.json: runtime dependencies must be empty, found ${JSON.stringify(deps)}`);
}
const envSrc = readFileSync(join(repo, 'src', 'env.mjs'), 'utf8');
const versionMatch = envSrc.match(/^export const VERSION = ['"]([^'"]+)['"]/m);
if (!versionMatch) errors.push('src/env.mjs: export const VERSION = \'...\' not found');
else if (versionMatch[1] !== pkg.version) {
  errors.push(`version mismatch: package.json ${pkg.version} vs src/env.mjs ${versionMatch[1]}`);
}

// d) local ESM import graph.
const ID = '[A-Za-z_$][\\w$]*';
const splitNames = (list) => list.split(',').map((s) => s.trim()).filter(Boolean);

function parseModule(file) {
  const text = readFileSync(file, 'utf8');
  const exports = new Set();
  const imports = []; // { target, names: [] | null (namespace / side effect) }

  for (const m of text.matchAll(new RegExp(`^export\\s+(?:async\\s+)?(?:function\\*?|class|const|let|var)\\s+(${ID})`, 'gm'))) {
    exports.add(m[1]);
  }
  if (/^export\s+default\b/m.test(text)) exports.add('default');
  for (const m of text.matchAll(/^export\s*\{([^}]*)\}\s*(?:from\s*['"]([^'"]+)['"])?/gm)) {
    const names = [];
    for (const spec of splitNames(m[1])) {
      const [local, alias] = spec.split(/\s+as\s+/).map((s) => s.trim());
      exports.add(alias || local);
      names.push(local);
    }
    if (m[2]?.startsWith('.')) imports.push({ target: m[2], names });
  }
  for (const m of text.matchAll(/^import\s+([\s\S]*?)\s*from\s*['"]([^'"]+)['"]/gm)) {
    if (!m[2].startsWith('.')) continue;
    const clause = m[1].trim();
    const names = [];
    let namespace = false;
    const braces = clause.match(/\{([\s\S]*)\}/);
    if (braces) for (const spec of splitNames(braces[1])) names.push(spec.split(/\s+as\s+/)[0].trim());
    const head = clause.replace(/\{[\s\S]*\}/, '').split(',').map((s) => s.trim()).filter(Boolean);
    for (const part of head) {
      if (part.startsWith('*')) namespace = true;
      else names.push('default');
    }
    imports.push({ target: m[2], names: namespace && !names.length ? null : names });
  }
  for (const m of text.matchAll(/^import\s*['"](\.[^'"]+)['"]/gm)) imports.push({ target: m[1], names: null });
  return { exports, imports };
}

const graphFiles = [...entries, ...srcFiles];
const modules = new Map();
const queue = [...graphFiles];
while (queue.length) {
  const file = queue.shift();
  if (modules.has(file) || !existsSync(file)) continue;
  const mod = parseModule(file);
  mod.edges = [];
  for (const imp of mod.imports) {
    const target = resolve(dirname(file), imp.target);
    imp.resolved = target;
    if (!existsSync(target)) { errors.push(`import: ${rel(file)} → ${imp.target} (file not found)`); continue; }
    mod.edges.push(target);
    if (!modules.has(target)) queue.push(target);
  }
  modules.set(file, mod);
}

let missingExports = 0;
for (const [file, mod] of modules) {
  for (const imp of mod.imports) {
    const target = modules.get(imp.resolved);
    if (!target || !imp.names) continue;
    for (const name of imp.names) {
      if (!target.exports.has(name)) {
        missingExports++;
        errors.push(`export: ${rel(file)} imports { ${name} } but ${rel(imp.resolved)} does not export it`);
      }
    }
  }
}

// DFS cycle check (white/grey/black).
const color = new Map();
const stack = [];
let cycles = 0;
function visit(file) {
  color.set(file, 1);
  stack.push(file);
  for (const next of modules.get(file)?.edges || []) {
    const c = color.get(next) || 0;
    if (c === 1) {
      cycles++;
      const loop = stack.slice(stack.indexOf(next)).concat(next).map(rel).join(' → ');
      errors.push(`cycle: ${loop}`);
    } else if (c === 0) visit(next);
  }
  stack.pop();
  color.set(file, 2);
}
for (const file of modules.keys()) if (!color.get(file)) visit(file);

await syntaxCheck;

if (errors.length) {
  console.error(`check failed (${errors.length} error${errors.length === 1 ? '' : 's'}):`);
  for (const e of errors) console.error(`  - ${e}`);
  process.exit(1);
}
const srcModules = [...modules.keys()].filter((f) => f.startsWith(join(repo, 'src') + '/') || f.startsWith(join(repo, 'src') + '\\')).length;
console.log(`check ok: ${syntaxFiles.length} files syntax-checked, ${srcModules} src modules acyclic, ${missingExports} missing exports, version ${pkg.version}, ${depCount} deps`);
