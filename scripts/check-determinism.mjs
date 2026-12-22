/**
 * Runs the built CLI and MCP server on a fixed test project and prints how many
 * outputs it hashed (recon/DETERMINISM-CONTRACT.md, section 5).
 *
 *   node scripts/check-determinism.mjs [--lang <locale>] [--tz <zone>] [--no-cache] [--out <hashes.json>] [--keep <dir>]
 *   node scripts/check-determinism.mjs --compare <hashes.json> <hashes.json> ...
 *
 * CI makes one hash file per operating system, language, time zone and cache
 * setting, then --compare fails on any difference between them. --keep saves
 * the compared text, to see what differs. --sdk is used by the script itself, so
 * that library calls also run under the chosen language and time zone.
 */
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const args = process.argv.slice(2);
const valueOf = name => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const root = process.cwd();
const cli = resolve(root, 'dist/index.js');

const target = 'src/health/metrics.ts';
const symbol = `${target}::scoreToGrade`;
const caller = 'src/graph/queries.ts::getImpact';

/** One simulation of each kind, with the arguments the MCP tool takes. */
const SIMULATIONS = [
  { operation: 'delete', target },
  { operation: 'move', target, destination: 'src/moved/metrics.ts' },
  { operation: 'rename', target, destination: 'src/health/renamed.ts' },
  { operation: 'split', target, destination: 'src/health/split.ts', symbols: ['scoreToGrade'] },
  { operation: 'merge', target, mergeTarget: 'src/health/display.ts' },
];

/** MCP tools that are not checked, and why. Any other tool without a call fails the run. */
const UNCHECKED_TOOLS = {
  claim_files: 'records an event',
  release_files: 'records an event',
  get_active_claims: 'reads recorded events',
  record_decision: 'records an event',
  get_decisions: 'reads recorded events',
};

/** Run details that release A may leave out before hashing. Nothing else may be. */
const RUN_FIELDS = /"(parsedAt|timestamp|scannedAt|generated_at)":\s*"[^"]*"|"parse_time_seconds":\s*[\d.]+/g;

/** A page is served on whichever port is free, so its address is a run detail too. */
const PAGE_ADDRESS = /http:\/\/127\.0\.0\.1:\d+/g;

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
    let clean = text.replace(RUN_FIELDS, '').replace(PAGE_ADDRESS, '<address>');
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
  save('verify-change', cliRun(['verify-change', '.', '--file', target, '--content', 'export const a = 1;', '--json'], [0, 1, 2]));
  save('diff', cliRun(['diff', 'HEAD~2', 'HEAD~1', '--json', '--no-security']));
  cliRun(['docs', '.', '-o', join(project, '.depwire'), '--no-gitignore']);
  for (const name of readdirSync(join(project, '.depwire')).filter(name => /\.md$|^metadata\.json$/.test(name)).sort()) {
    save(`docs/${name}`, readFileSync(join(project, '.depwire', name), 'utf8'));
  }

  for (const [action, ...options] of [
    ['delete'],
    ['move', '--destination', 'src/moved/metrics.ts'],
    ['rename', '--new-name', 'renamed.ts'],
    ['split', '--new-file', 'src/health/split.ts', '--symbols', 'scoreToGrade'],
    ['merge', '--source', 'src/health/display.ts'],
  ]) {
    save(`whatif/${action}`, cliRun(['whatif', '.', '--simulate', action, '--target', target, ...options, '--json'], [0, 1])); // high risk exits 1
  }

  // The data behind the visual pages, as each page gets it.
  const pages = async (name, argv, paths) => {
    const bodies = await serve(project, env, argv, paths);
    paths.forEach((path, i) => save(`page/${name}${path}`, bodies[i]));
  };
  await pages('viz', ['viz', '.', '--no-open'], ['/api/graph']);
  await pages('whatif', ['whatif', '.', '--simulate', 'delete', '--target', target], ['/', '/api/current', '/api/simulated', '/api/result']);
  // The project has more commits than samples, so the choice of commits shows.
  await pages('temporal', ['temporal', '.', '--strategy', 'monthly', '--commits', '3'], ['/api/data']);
  for (const name of readdirSync(join(project, '.depwire/temporal')).sort()) {
    save(`temporal/${name}`, readFileSync(join(project, '.depwire/temporal', name), 'utf8'));
  }

  const values = join(work, 'sdk.json');
  const sdk = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--sdk', project, values], { cwd: root, env, encoding: 'utf8' });
  if (sdk.status !== 0) throw new Error(`SDK run exited ${sdk.status}: ${sdk.error ?? sdk.stderr}`);
  for (const [name, value] of Object.entries(JSON.parse(readFileSync(values, 'utf8')))) save(name, JSON.stringify(value, null, 1));

  const client = new Client({ name: 'determinism', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cli, 'mcp', ...(cache ? [] : ['--no-cache'])], env, cwd: project, stderr: 'ignore',
  }));
  try {
    const called = new Set();
    const ask = async (name, argv = {}) => {
      called.add(name);
      const result = await client.callTool({ name, arguments: argv }, undefined, { timeout: 120_000 });
      return result.content.map(item => item.text).join('\n');
    };
    const call = async (name, argv, label = name) => save(`mcp/${label}`, await ask(name, argv));
    await call('connect_repo', { source: project });
    await call('get_architecture_summary');
    await call('list_files');
    await call('get_health_score');
    await call('find_dead_code', { confidence: 'low' });
    await call('get_symbol_info', { name: 'scoreToGrade' });
    await call('get_dependencies', { symbol: caller });
    await call('get_dependents', { symbol });
    await call('impact_analysis', { symbol });
    await call('get_file_context', { filePath: 'src/mcp/tools.ts' });
    await call('search_symbols', { query: 's', limit: 40 });
    await call('affected_files', { file_path: target });
    await call('verify_change', { file_path: target, new_content: 'export const a = 1;' });
    for (const simulation of SIMULATIONS) await call('simulate_change', simulation, `simulate_change/${simulation.operation}`);
    await call('security_scan', { dependencyAudit: false });
    await call('visualize_graph', { maxFiles: 40 });
    await call('get_project_docs', { doc_type: 'files' });
    const { status, generated } = JSON.parse(await ask('update_project_docs')); // the answer also has the time it took
    if (status !== 'success') throw new Error('update_project_docs failed');
    for (const name of generated) save(`mcp/update_project_docs/${name}`, readFileSync(join(project, '.depwire', name), 'utf8'));
    await call('get_temporal_graph', { commits: 4, strategy: 'monthly' });
    const { tools } = await client.listTools();
    save('mcp/tools', JSON.stringify(tools, null, 1));
    const forgotten = tools.map(tool => tool.name).filter(name => !called.has(name) && !(name in UNCHECKED_TOOLS));
    if (forgotten.length) throw new Error(`MCP tools without a check: ${forgotten.join(', ')}`);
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

/** Starts a command that serves a page, reads the given paths and stops it. */
function serve(project, env, argv, paths) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [cli, ...argv], { cwd: project, env });
    let output = '';
    let bodies;
    let error;
    const stop = reason => { error ??= reason; child.kill(); };
    const timer = setTimeout(() => stop(new Error('timed out')), 120_000);
    const read = async chunk => {
      const started = /http:\/\/127\.0\.0\.1:\d+/.test(output);
      output += chunk;
      const url = output.match(/http:\/\/127\.0\.0\.1:\d+(?=\s)/)?.[0];
      if (started || !url) return;
      try {
        bodies = await Promise.all(paths.map(async path => {
          const response = await fetch(url + path);
          if (!response.ok) throw new Error(`${path} answered ${response.status}`);
          return response.text();
        }));
        child.kill();
      } catch (reason) {
        stop(reason);
      }
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.on('close', () => {
      clearTimeout(timer);
      if (bodies && !error) done(bodies);
      else fail(new Error(`depwire ${argv[0]} served no page: ${error?.message ?? ''}\n${output}`));
    });
  });
}

/** Return values of the packages other programs import: depwire-cli/sdk, /graph and /tools. */
async function sdkValues(project) {
  const load = name => import(pathToFileURL(resolve(root, `dist/${name}.js`)).href);
  const [sdk, graphs, { toolRegistry }] = [await load('sdk'), await load('graph'), await load('tools')];
  const values = {};
  const parsed = await sdk.parseProject(project);
  const graph = sdk.buildGraph(parsed, project);
  values['sdk/parseProject'] = parsed;
  values['sdk/unresolved'] = [sdk.aggregateUnresolvedImports, sdk.aggregateUnresolvedCalls,
    sdk.aggregateUnresolvedExports, sdk.aggregateUnresolvedTypeRefs].map(aggregate => aggregate(parsed));
  // Its stats hold a duration, which is a run detail.
  values['sdk/detectCrossLanguageEdges'] = sdk.detectCrossLanguageEdges(parsed, project, graph).edges;
  values['sdk/calculateHealthScore'] = sdk.calculateHealthScore(graph, project, { persistHistory: false });
  values['sdk/analyzeDeadCode'] = sdk.analyzeDeadCode(graph, project, { confidence: 'low' });
  values['sdk/searchSymbols'] = sdk.searchSymbols(graph, 's');
  values['sdk/getImpact'] = sdk.getImpact(graph, symbol);
  values['sdk/getArchitectureSummary'] = sdk.getArchitectureSummary(graph, project);
  values['sdk/analyzeCyclicGroups'] = sdk.analyzeCyclicGroups(graph);
  values['sdk/scanSecurity'] = await sdk.scanSecurity(project, graph, { dependencyAudit: false, graphAware: true });
  values['sdk/computeDiff'] = await sdk.computeDiff('HEAD~2', 'HEAD~1', project, { noSecurity: true });
  values['graph/serializeGraph'] = graphs.serializeGraph(graph, project);
  values['graph/findSymbols'] = graphs.findSymbols(graph, 'name');
  values['graph/getFileSummary'] = graphs.getFileSummary(graph);
  values['graph/getAffectedFiles'] = graphs.getAffectedFiles(graph, target);
  values['graph/getDependencies'] = graphs.getDependencies(graph, caller);
  values['graph/getDependents'] = graphs.getDependents(graph, symbol);

  const toolArguments = {
    get_symbol_info: [{ name: 'scoreToGrade' }],
    get_dependencies: [{ symbol: caller }],
    get_dependents: [{ symbol }],
    impact_analysis: [{ symbol }],
    get_file_context: [{ filePath: 'src/mcp/tools.ts' }],
    search_symbols: [{ query: 's', limit: 40 }],
    affected_files: [{ file_path: target }],
    simulate_change: SIMULATIONS,
  };
  const context = {
    graph,
    getRepoMeta: () => ({ name: 'project', root: project }),
    getPrecomputed: async () => ({ status: 'unavailable', reason: 'not computed here' }),
  };
  for (const tool of toolRegistry.filter(tool => tool.requires === 'graph')) {
    values[`tools/${tool.name}`] = [];
    for (const input of toolArguments[tool.name] ?? [{}]) values[`tools/${tool.name}`].push(await tool.handler(input, context));
  }
  return values;
}

if (args[0] === '--compare') {
  compare(args.slice(1));
} else if (args[0] === '--sdk') {
  writeFileSync(args[2], JSON.stringify(await sdkValues(args[1])));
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
