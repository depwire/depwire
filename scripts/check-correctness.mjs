/**
 * Compares Depwire's answers with the TypeScript compiler's own reference finder.
 *
 *   node scripts/check-correctness.mjs             check the pinned repositories against the recorded results
 *   node scripts/check-correctness.mjs --update    record the current results
 *   node scripts/check-correctness.mjs --repo <dir> [--scope src/]    measure any other project, record nothing
 *   --details <dir>    also write every wrong answer to a file
 *
 * The compiler is only used here. It is not part of the package. Run `npm run build` first.
 * Any difference from test/correctness/repositories.json fails, better or worse, so
 * that each change in correctness shows up in the pull request that causes it.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const args = process.argv.slice(2);
const valueOf = name => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const home = resolve(fileURLToPath(import.meta.url), '../..');
const cli = join(home, 'dist/index.js');
const recordFile = join(home, 'test/correctness/repositories.json');

/** Fixed commits, so that only Depwire can change a result. */
const REPOSITORIES = [
  { name: 'depwire', url: 'https://github.com/depwire/depwire.git', commit: '3d54e6216cb46ceeb34fe759ce3b762a4401b169', scope: 'src/', install: true },
  { name: 'express', url: 'https://github.com/expressjs/express.git', commit: '7ef98448f8b38099ab1ded55e458538ad47a51e7', scope: 'lib/' },
];

const run = (command, argv, cwd) => execFileSync(command, argv, { cwd, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' && command === 'npm' });

function answers(project) {
  const out = mkdtempSync(join(tmpdir(), 'correctness-out-'));
  try {
    run(process.execPath, [cli, 'parse', project, '-o', out], project);
    const dead = run(process.execPath, [cli, 'dead-code', project, '--json'], project);
    return { graph: JSON.parse(readFileSync(join(out, 'depwire-output.json'), 'utf8')), dead: JSON.parse(dead).symbols };
  } finally { rmSync(out, { recursive: true, force: true }); }
}

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const CALLERS = new Set(['function', 'method', 'class']);

function measure(project, scope) {
  const { graph, dead } = answers(project);
  const files = [...new Set(graph.nodes.map(node => node.filePath))].filter(file => CODE.test(file)).map(file => join(project, file));
  const options = { allowJs: true, checkJs: false, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext, noEmit: true, strict: true, skipLibCheck: true, types: [] };
  const service = ts.createLanguageService({
    getScriptFileNames: () => files, getScriptVersion: () => '1',
    getScriptSnapshot: file => (existsSync(file) ? ts.ScriptSnapshot.fromString(readFileSync(file, 'utf8')) : undefined),
    getCurrentDirectory: () => project, getCompilationSettings: () => options, getDefaultLibFileName: ts.getDefaultLibFilePath,
    fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, readDirectory: ts.sys.readDirectory,
    directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories,
  });
  const program = service.getProgram();
  const relativePath = file => relative(project, file).replaceAll('\\', '/');
  const lineOf = (source, position) => source.getLineAndCharacterOfPosition(position).line + 1;

  const byFile = new Map();
  for (const node of graph.nodes) byFile.set(node.filePath, [...(byFile.get(node.filePath) ?? []), node]);
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const incoming = new Map();
  for (const edge of graph.edges) incoming.set(edge.target, [...(incoming.get(edge.target) ?? []), edge.source]);

  /** The compiler's declaration for a Depwire symbol. */
  function declarationOf(node) {
    const source = program.getSourceFile(join(project, node.filePath));
    let found;
    const visit = item => {
      if (found) return;
      const name = item.name && (ts.isIdentifier(item.name) || ts.isPrivateIdentifier(item.name)) ? item.name : undefined;
      if (name && name.text.replace(/^#/, '') === node.name.replace(/^#/, '')) {
        const lines = [lineOf(source, item.getStart(source)), lineOf(source, name.getStart(source))];
        if (ts.isVariableDeclaration(item)) lines.push(lineOf(source, item.parent.parent.getStart(source)));
        if (lines.includes(node.startLine)) { found = item; return; }
      }
      ts.forEachChild(item, visit);
    };
    if (source) visit(source);
    return found && { source, declaration: found };
  }

  /** The smallest function, method or class around a line, or the file itself. */
  function callerAt(file, line) {
    let best;
    for (const node of byFile.get(file) ?? []) {
      if (CALLERS.has(node.kind) && node.startLine <= line && line <= node.endLine
        && (!best || node.endLine - node.startLine < best.endLine - best.startLine)) best = node;
    }
    return best?.id ?? `${file}::__file__`;
  }

  /** Every use of a symbol outside its own body; undefined when its declaration is not found. */
  function usesOf(node) {
    const target = declarationOf(node);
    if (!target) return undefined;
    const uses = [];
    for (const symbol of service.findReferences(target.source.fileName, target.declaration.name.getStart(target.source)) ?? []) {
      for (const reference of symbol.references) {
        const file = relativePath(reference.fileName);
        const position = reference.textSpan.start;
        const inside = file === node.filePath && position >= target.declaration.getStart(target.source) && position < target.declaration.end;
        if (reference.isDefinition || inside) continue;
        const source = program.getSourceFile(reference.fileName);
        let token = ts.getTokenAtPosition(source, position);
        while (token && !ts.isImportDeclaration(token) && !ts.isExportDeclaration(token)) token = token.parent;
        const line = lineOf(source, position);
        uses.push({ file, line, isImport: Boolean(token), from: callerAt(file, line) });
      }
    }
    return uses;
  }

  const details = { deadButUsed: [], missingLinks: [], missingFileLevelLinks: [], wrongLinks: [], notChecked: [] };
  const result = { highDeadCode: { checked: 0, reallyUsed: 0, notChecked: 0 },
    functionLinks: { real: 0, found: 0 }, fileLevelLinks: { real: 0, found: 0 }, reportedLinks: { checked: 0, wrong: 0 } };

  for (const symbol of dead) {
    if (symbol.confidence !== 'high' || !CODE.test(symbol.file)) continue;
    const node = byFile.get(symbol.file)?.find(item => item.name === symbol.name && item.startLine === symbol.line);
    const uses = node && usesOf(node);
    const place = `${symbol.file}:${symbol.line} ${symbol.name}`;
    if (!uses) { result.highDeadCode.notChecked++; details.notChecked.push(place); continue; }
    result.highDeadCode.checked++;
    if (uses.length) { result.highDeadCode.reallyUsed++; details.deadButUsed.push(`${place} (used at ${uses[0].file}:${uses[0].line})`); }
  }

  for (const node of graph.nodes) {
    if (!node.filePath.startsWith(scope) || !['function', 'method'].includes(node.kind) || !CODE.test(node.filePath)
      || node.name === 'constructor' || /\.test\./.test(node.filePath)) continue;
    const uses = usesOf(node);
    if (!uses) continue;
    const reported = new Set((incoming.get(node.id) ?? []).filter(source => source !== node.id));
    const real = new Set(uses.filter(use => !use.isImport && use.from !== node.id).map(use => use.from));
    for (const source of real) {
      const isFile = source.endsWith('::__file__');
      const group = isFile ? result.fileLevelLinks : result.functionLinks;
      group.real++;
      if (reported.has(source)) group.found++;
      else (isFile ? details.missingFileLevelLinks : details.missingLinks).push(`${source} -> ${node.id}`);
    }
    for (const source of reported) {
      if (source.endsWith('::__file__')) continue;
      result.reportedLinks.checked++;
      const from = nodes.get(source);
      if (!real.has(source) && !uses.some(use => use.file === from.filePath && use.line >= from.startLine && use.line <= from.endLine)) {
        result.reportedLinks.wrong++;
        details.wrongLinks.push(`${source} -> ${node.id}`);
      }
    }
  }
  return { result, details };
}

function report(name, { result, details }) {
  const { highDeadCode: dead, functionLinks: links, fileLevelLinks: fileLinks, reportedLinks: reported } = result;
  const percent = (part, whole) => (whole ? `${((100 * part) / whole).toFixed(1)}%` : 'none');
  console.log(`${name}
  "high" dead code that is really used: ${dead.reallyUsed} of ${dead.checked} (${dead.notChecked} not checked)
  real links between functions found:   ${links.found} of ${links.real} (${percent(links.found, links.real)})
  real links from file level found:     ${fileLinks.found} of ${fileLinks.real} (${percent(fileLinks.found, fileLinks.real)})
  reported links that are wrong:        ${reported.wrong} of ${reported.checked}`);
  const folder = valueOf('--details');
  if (!folder) return;
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${name}.json`), `${JSON.stringify(details, null, 2)}\n`);
}

if (!existsSync(cli)) throw new Error('dist/index.js is missing. Run `npm run build` first.');
const other = valueOf('--repo');
if (other) {
  report('project', measure(resolve(other), valueOf('--scope') ?? 'src/'));
} else {
  const results = {};
  for (const { name, url, commit, scope, install } of REPOSITORIES) {
    const folder = mkdtempSync(join(tmpdir(), `correctness-${name}-`));
    try {
      run('git', ['init', '-q'], folder);
      run('git', ['fetch', '-q', '--depth', '1', url, commit], folder);
      run('git', ['checkout', '-q', 'FETCH_HEAD'], folder);
      // Without its packages, the compiler cannot follow calls through their types.
      if (install) run('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], folder);
      const measured = measure(folder, scope);
      report(name, measured);
      results[name] = { commit, ...measured.result };
    } finally { rmSync(folder, { recursive: true, force: true }); }
  }
  const text = `${JSON.stringify(results, null, 2)}\n`;
  if (args.includes('--update')) {
    writeFileSync(recordFile, text);
    console.log(`Recorded in ${relative(home, recordFile)}`);
  } else if (!existsSync(recordFile) || readFileSync(recordFile, 'utf8').replaceAll('\r\n', '\n') !== text) {
    console.error('These results differ from test/correctness/repositories.json. If the change is right, record it with --update and explain it in the pull request.');
    process.exitCode = 1;
  } else console.log('Same as recorded.');
}
