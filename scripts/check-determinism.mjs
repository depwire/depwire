/**
 * Runs the built CLI and MCP server on a fixed test project and prints how many
 * outputs it hashed (recon/DETERMINISM-CONTRACT.md, section 5).
 *
 *   node scripts/check-determinism.mjs [--lang <locale>] [--tz <zone>] [--no-cache] [--out <hashes.json>] [--keep <dir>]
 *   node scripts/check-determinism.mjs --compare <hashes.json> <hashes.json> ...
 *
 * CI makes one hash file per operating system, language, time zone and cache
 * setting, then --compare fails on any difference between them. --keep saves
 * the compared text, to see what differs.
 */
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const args = process.argv.slice(2);
const valueOf = name => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const root = process.cwd();
const cli = resolve(root, 'dist/index.js');

const symbol = 'src/health/metrics.ts::scoreToGrade';

/** Run details that release A may leave out before hashing. Nothing else may be. */
const RUN_FIELDS = /"(parsedAt|timestamp|scannedAt|generated_at)":\s*"[^"]*"|"parse_time_seconds":\s*[\d.]+/g;

function compare(files) {
  const missing = files.filter(file => !existsSync(file));
  for (const file of missing) console.error(`MISSING ${file}: that run made no hashes`);
  const runs = files.filter(file => existsSync(file)).map(file => ({ file, hashes: JSON.parse(readFileSync(file, 'utf8')) }));
  const names = [...new Set(runs.flatMap(run => Object.keys(run.hashes)))].sort();
  const different = names.filter(name => new Set(runs.map(run => run.hashes[name])).size > 1);
  for (const name of different) {
    console.error(`DIFFERENT ${name}`);
    for (const run of runs) console.error(`  ${run.hashes[name] ?? 'missing'}  ${run.file}`);
  }
  if (names.length === 0) throw new Error('No hashes to compare');
  if (!different.length) console.log(`${names.length} outputs identical in ${runs.length} runs`);
  if (different.length || missing.length) process.exit(1);
}

function git(cwd, date, ...argv) {
  const identity = { GIT_AUTHOR_NAME: 'Depwire Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Depwire Test', GIT_COMMITTER_EMAIL: 'test@example.com' };
  const result = spawnSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-c', 'core.fileMode=false',
    '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...argv], {
    cwd, encoding: 'utf8', env: { ...process.env, ...identity, ...(date && { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }) },
  });
  if (result.status !== 0) throw new Error(`git ${argv[0]} failed: ${result.error ?? result.stderr}`);
  return result.stdout.trim();
}

/** The same bytes, paths and commits on every computer. */
function makeProject(dir) {
  mkdirSync(dir, { recursive: true });
  git(dir, null, 'init', '-q');
  const commit = (date, message) => { git(dir, null, 'add', '-Af'); git(dir, date, 'commit', '-qm', message); };
  // Dates near midnight UTC fall in another month elsewhere; names sort differently per language.
  const dates = ['2026-01-31T21:30:00Z', '2026-02-10T12:00:00Z', '2026-02-28T21:30:00Z',
    '2026-03-10T12:00:00Z', '2026-03-31T21:30:00Z'];
  const names = ['Zebra', 'apple', 'ycell', 'icell', 'ärger'];
  mkdirSync(join(dir, 'names'));
  names.forEach((name, i) => {
    writeFileSync(join(dir, `names/${name}.ts`), `import { shared } from './shared';\nexport function use_${i}() { return shared(); }\n`);
    writeFileSync(join(dir, 'names/shared.ts'), `export function shared() { return ${i}; }\n// TODO: step ${i}\n`);
    commit(dates[i], `add ${name} | step ${i}`);
  });
  git(root, null, 'archive', '--format=tar', '-o', join(dir, 'source.tar'), 'HEAD', 'src', 'test/fixtures');
  const tar = spawnSync('tar', ['-xf', 'source.tar'], { cwd: dir, encoding: 'utf8' });
  if (tar.status !== 0) throw new Error(`tar failed: ${tar.error ?? tar.stderr}`);
  rmSync(join(dir, 'source.tar'));
  commit('2026-04-10T12:00:00Z', 'add source');
}

async function run(work, { lang, tz, cache }) {
  const project = join(work, 'project');
  const out = join(work, 'out');
  makeProject(project);
  mkdirSync(out);
  const env = { ...process.env, LC_ALL: lang, LANG: lang, TZ: tz, NO_COLOR: '1', CI: '1', BROWSER: 'none' };
  const spellings = [project, JSON.stringify(project).slice(1, -1), project.replaceAll('\\', '/')];
  const files = {};
  const save = (name, text) => {
    let clean = text.replace(RUN_FIELDS, '');
    for (const spelling of spellings) clean = clean.replaceAll(spelling, '<project>');
    files[name] = clean;
  };
  const cliRun = (argv, allowed = [0]) => {
    if (!cache) for (const suffix of ['', '-wal', '-shm']) rmSync(join(project, `.depwire/cache.db${suffix}`), { force: true });
    const result = spawnSync(process.execPath, [cli, ...argv], { cwd: project, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    if (!allowed.includes(result.status)) throw new Error(`depwire ${argv[0]} exited ${result.status}: ${result.error ?? result.stderr}`);
    return result.stdout;
  };

  cliRun(['parse', '.', '-o', out]);
  save('parse', readFileSync(join(out, 'depwire-output.json'), 'utf8'));
  save('AGENTS.md', readFileSync(join(project, '.depwire/AGENTS.md'), 'utf8'));
  save('health', cliRun(['health', '.', '--json']));
  save('dead-code', cliRun(['dead-code', '.', '--json', '--include-low']));
  save('affected', cliRun(['affected', 'src/graph/queries.ts', '--json']));
  save('query', cliRun(['query', '.', symbol, '--json']));
  save('query-ambiguous', cliRun(['query', '.', 'name', '--json'], [0, 1, 3])); // several matches exit 3
  save('security-json', cliRun(['security', '.', '--no-dependency-audit', '--format', 'json']));
  save('security-sarif', cliRun(['security', '.', '--no-dependency-audit', '--format', 'sarif']));
  save('verify-change', cliRun(['verify-change', '.', '--file', 'src/health/metrics.ts', '--content', 'export const a = 1;', '--json'], [0, 1, 2]));
  save('diff', cliRun(['diff', 'HEAD~2', 'HEAD~1', '--json', '--no-security']));
  cliRun(['docs', '.', '-o', join(project, '.depwire'), '--no-gitignore']);
  for (const name of readdirSync(join(project, '.depwire')).filter(name => /\.md$|^metadata\.json$/.test(name)).sort()) {
    save(`docs/${name}`, readFileSync(join(project, '.depwire', name), 'utf8'));
  }

  // The project has more commits than samples, so the choice of commits shows.
  await temporal(project, env);
  for (const name of readdirSync(join(project, '.depwire/temporal')).sort()) {
    save(`temporal/${name}`, readFileSync(join(project, '.depwire/temporal', name), 'utf8'));
  }

  const client = new Client({ name: 'determinism', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cli, 'mcp', ...(cache ? [] : ['--no-cache'])], env, cwd: project, stderr: 'ignore',
  }));
  try {
    const call = async (name, argv = {}, label = name) => {
      const result = await client.callTool({ name, arguments: argv }, undefined, { timeout: 120_000 });
      save(`mcp/${label}`, result.content.map(item => item.text).join('\n'));
    };
    await call('connect_repo', { source: project });
    await call('get_architecture_summary');
    await call('list_files');
    await call('get_health_score');
    await call('find_dead_code', { confidence: 'low' });
    await call('get_symbol_info', { name: 'scoreToGrade' });
    await call('get_dependencies', { symbol });
    await call('get_dependents', { symbol });
    await call('impact_analysis', { symbol });
    await call('get_file_context', { filePath: 'src/mcp/tools.ts' });
    await call('search_symbols', { query: 's', limit: 40 });
    await call('affected_files', { file_path: 'src/health/metrics.ts' });
    await call('verify_change', { file_path: 'src/health/metrics.ts', new_content: 'export const a = 1;' });
    await call('get_project_docs', { doc_type: 'files' });
    await call('get_temporal_graph', { commits: 4, strategy: 'monthly' });
  } finally {
    await client.close();
  }

  const keep = valueOf('--keep');
  const hashes = {};
  for (const [name, text] of Object.entries(files)) {
    hashes[name] = createHash('sha256').update(text).digest('hex');
    if (keep) {
      mkdirSync(resolve(keep), { recursive: true });
      writeFileSync(join(resolve(keep), name.replaceAll('/', '__')), text);
    }
  }
  return hashes;
}

/** `depwire temporal` saves its snapshots, then serves a page until stopped. */
function temporal(project, env) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [cli, 'temporal', '.', '--strategy', 'monthly', '--commits', '3', '-p', '0'], { cwd: project, env });
    let output = '';
    const timer = setTimeout(() => { child.kill(); fail(new Error(`temporal timed out: ${output}`)); }, 120_000);
    const read = chunk => { output += chunk; if (/✓ Created \d+ snapshots/.test(output)) child.kill(); };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('close', () => {
      clearTimeout(timer);
      if (/✓ Created \d+ snapshots/.test(output)) done();
      else fail(new Error(`temporal failed: ${output}`));
    });
  });
}

if (args[0] === '--compare') {
  compare(args.slice(1));
} else {
  if (!existsSync(cli)) throw new Error('Run npm run build first');
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'depwire-determinism-')));
  try {
    const hashes = await run(work, {
      lang: valueOf('--lang') ?? 'en_US.UTF-8', tz: valueOf('--tz') ?? 'UTC', cache: !args.includes('--no-cache'),
    });
    const out = valueOf('--out');
    if (out) writeFileSync(out, JSON.stringify(hashes, null, 2) + '\n');
    console.log(`${Object.keys(hashes).length} outputs hashed on ${process.platform}, Node ${process.version}`);
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
