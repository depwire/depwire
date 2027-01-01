/**
 * Compares Depwire's answers with the TypeScript compiler's own reference finder.
 *
 *   node scripts/check-correctness.mjs             check the pinned repositories against the recorded results
 *   node scripts/check-correctness.mjs --update    record the current results
 *   node scripts/check-correctness.mjs --repo <dir> [--scope src/]    measure any other project, record nothing
 *   --details <dir>    also write every wrong answer to a file
 *
 * The compiler is only used here. It is not part of the package. Run `npm run build` first.
 * Every wrong answer is listed in test/correctness/repositories.json. Any difference from it fails,
 * better or worse, so that each change in correctness shows up in the pull request that causes it.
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
  const options = { allowJs: true, checkJs: false, target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.Preserve,
    moduleResolution: ts.ModuleResolutionKind.Bundler, moduleDetection: ts.ModuleDetectionKind.Force, noEmit: true, strict: true, skipLibCheck: true, types: [] };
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
    return found && { source, name: found.name, declaration: found };
  }

  /** Lines of the second half of a getter and setter pair, which Depwire reports as one symbol. */
  const otherHalf = new Map();
  const covers = (node, line) => (line >= node.startLine && line <= node.endLine)
    || (otherHalf.has(node.id) && line >= otherHalf.get(node.id)[0] && line <= otherHalf.get(node.id)[1]);

  /** The smallest function, method or class around a line, or the file itself. */
  function callerAt(file, line) {
    let best;
    for (const node of byFile.get(file) ?? []) {
      if (CALLERS.has(node.kind) && covers(node, line)
        && (!best || node.endLine - node.startLine < best.endLine - best.startLine)) best = node;
    }
    return best?.id ?? `${file}::__file__`;
  }

  /** Every function with a name: what the name is, and the whole declaration. */
  function functionsIn(source) {
    const found = [];
    const visit = item => {
      if (ts.isFunctionLike(item) && item.body && !ts.isConstructorDeclaration(item)) {
        let whole = item;
        while (ts.isParenthesizedExpression(whole.parent)) whole = whole.parent;
        const parent = whole.parent;
        let name = item.name;
        if (!ts.isFunctionDeclaration(item) && parent) {
          if ((ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) && parent.initializer === whole) {
            name = parent.name; whole = parent;
          } else if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && parent.right === whole
            && ts.isPropertyAccessExpression(parent.left)) {
            // `module.exports = function name` is known by its own name.
            name = parent.left.name.text === 'exports' && item.name ? item.name : parent.left.name;
            whole = parent;
          }
        }
        if (name && (ts.isIdentifier(name) || ts.isPrivateIdentifier(name))) found.push({ source, name, declaration: whole });
      }
      ts.forEachChild(item, visit);
    };
    visit(source);
    return found;
  }

  /** Whether a name only declares something, such as a method that overrides another. */
  function isDeclaration(token) {
    const parent = token.parent;
    return parent?.name === token && (ts.isFunctionLike(parent) || ts.isClassLike(parent) || ts.isPropertyDeclaration(parent)
      || ts.isPropertySignature(parent) || ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent)
      || ts.isInterfaceDeclaration(parent) || ts.isTypeAliasDeclaration(parent));
  }

  /** Whether something used in a place has this function as its type, under another name or through `module.exports = require(...)`. */
  function leadsTo(target, from, isFile) {
    const source = program.getSourceFile(join(project, from.filePath));
    const checker = program.getTypeChecker();
    const names = target.declaration;
    let found = false;
    const visit = item => {
      if (found) return;
      if (ts.isIdentifier(item) || ts.isPropertyAccessExpression(item) || (ts.isCallExpression(item) && item.expression.getText(source) === 'require')) {
        const line = lineOf(source, item.getStart(source));
        if ((isFile || covers(from, line)) && !isDeclaration(item)) {
          const type = checker.getNonNullableType(checker.getTypeAtLocation(item));
          for (const signature of [...type.getCallSignatures(), ...type.getConstructSignatures()]) {
            const at = signature.declaration;
            if (at?.getSourceFile() === target.source && at.pos >= names.pos && at.end <= names.end && (at === names || at === names.initializer || at === names.right)) { found = true; return; }
          }
        }
      }
      ts.forEachChild(item, visit);
    };
    if (source) visit(source);
    return found;
  }

  /** Whether a place uses this name on something the compiler has no type for, so that it cannot judge a link from there. */
  function isUntyped(name, from, isFile) {
    const source = program.getSourceFile(join(project, from.filePath));
    let found = false;
    const visit = item => {
      if (found) return;
      if (ts.isPropertyAccessExpression(item) && item.name.text === name && !program.getTypeChecker().getSymbolAtLocation(item.name)) {
        const line = lineOf(source, item.name.getStart(source));
        if (isFile || covers(from, line)) { found = true; return; }
      }
      ts.forEachChild(item, visit);
    };
    if (source) visit(source);
    return found;
  }

  /**
   * Whether a name refers to another implementation. The compiler also lists the uses of every
   * other class with the same interface or base, but calling one of them does not use this one.
   */
  function isAnother(token, declaration) {
    const parent = token.parent;
    if (!ts.isPropertyAccessExpression(parent) || parent.name !== token) return false;
    const found = program.getTypeChecker().getSymbolAtLocation(token)?.declarations ?? [];
    if (!found.length || found.some(item => !(item.body || item.initializer?.body || (ts.isPropertyDeclaration(item) && ts.isClassLike(item.parent))))) return false;
    if (found.some(item => item === declaration || item === declaration.initializer || (item.pos >= declaration.pos && item.end <= declaration.end && item.getSourceFile() === declaration.getSourceFile()))) return false;
    // `this.use = (path) => ...` in a constructor is what the field `use` of that class holds.
    const set = [declaration, declaration.parent].find(item => item && ts.isBinaryExpression(item) && ts.isPropertyAccessExpression(item.left));
    const field = set && program.getTypeChecker().getSymbolAtLocation(set.left.name);
    if (field?.declarations?.some(item => found.includes(item))) return false;
    // `super.run()` runs the base's own `run`, never one that overrides it.
    if (parent.expression.kind === ts.SyntaxKind.SuperKeyword) return true;
    // A method that this one overrides is still a use of this one.
    const checker = program.getTypeChecker();
    const bases = type => (type.isClassOrInterface() ? checker.getBaseTypes(type) : []).flatMap(base => [base, ...bases(base)]);
    const container = ts.isClassLike(declaration.parent) ? checker.getTypeAtLocation(declaration.parent) : undefined;
    if (!container || !bases(container).some(base => found.some(item => base.symbol?.declarations?.includes(item.parent)))) return true;
    // But `this.run()` in one subclass is no use of the `run` that another subclass overrides it with.
    const receiver = checker.getTypeAtLocation(parent.expression);
    const known = checker.getBaseConstraintOfType(receiver) ?? receiver;
    return known.isClass() && ![container, ...bases(container)].some(type => type.symbol === known.symbol);
  }

  /**
   * What each name in the project refers to. The reference finder stops at `module.exports = { f }`
   * and `const { f } = require(...)`, but the compiler knows where such a name leads.
   */
  const namedFrom = new Map();
  /** The declarations behind a symbol, through other names for the same thing. */
  function origins(symbol, seen = new Set()) {
    const checker = program.getTypeChecker();
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
    if (!symbol || seen.has(symbol)) return [];
    seen.add(symbol);
    return (symbol.declarations ?? []).flatMap(item => {
      if (ts.isShorthandPropertyAssignment(item)) return origins(checker.getShorthandAssignmentValueSymbol(item), seen);
      if (ts.isPropertyAssignment(item) && ts.isIdentifier(item.initializer)) return origins(checker.getSymbolAtLocation(item.initializer), seen);
      if (ts.isBindingElement(item) && ts.isObjectBindingPattern(item.parent)) return origins(memberOf(item), seen);
      if (ts.isPropertyAccessExpression(item) && ts.isBinaryExpression(item.parent) && item.parent.left === item) item = item.parent;
      if (ts.isBinaryExpression(item) && ts.isIdentifier(item.right)) return origins(checker.getSymbolAtLocation(item.right), seen);
      return [item];
    });
  }
  /** The member that `{ f }` or `{ f: g }` takes out of an object. */
  function memberOf(element) {
    const name = element.propertyName ?? element.name;
    return ts.isIdentifier(name) ? program.getTypeChecker().getTypeAtLocation(element.parent).getProperty(name.text) : undefined;
  }
  for (const path of files) {
    const source = program.getSourceFile(path);
    const visit = item => {
      if (ts.isIdentifier(item) && !isDeclaration(item)) {
        const parent = item.parent;
        const symbol = ts.isShorthandPropertyAssignment(parent) ? program.getTypeChecker().getShorthandAssignmentValueSymbol(parent)
          : ts.isBindingElement(parent) && parent.initializer !== item ? memberOf(parent) : program.getTypeChecker().getSymbolAtLocation(item);
        // The name on the left of `x.f = function` sets it.
        const isSet = ts.isPropertyAccessExpression(parent) && parent.name === item && ts.isBinaryExpression(parent.parent)
          && parent.parent.left === parent && parent.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        if (!isSet) for (const origin of new Set(origins(symbol))) namedFrom.set(origin, [...(namedFrom.get(origin) ?? []), item]);
      }
      ts.forEachChild(item, visit);
    };
    if (source) visit(source);
  }

  /** Every place that refers to a symbol. Comments and other declarations are not uses. */
  function usesOf({ source: ownSource, name, declaration }) {
    const uses = [];
    const seen = new Set();
    const add = (token, isPackageType) => {
      const source = token.getSourceFile();
      const position = token.getStart(source);
      if (seen.has(`${source.fileName}:${position}`) || isDeclaration(token)) return;
      seen.add(`${source.fileName}:${position}`);
      let isImport = false;
      for (let item = token; item; item = item.parent) {
        if (ts.isImportDeclaration(item) || ts.isExportDeclaration(item)) isImport = true;
        if (ts.isJSDoc(item)) return;
      }
      const file = relativePath(source.fileName);
      const line = lineOf(source, position);
      // A use inside the symbol's own body is no use, but a link from there is not wrong either.
      const inside = source === ownSource && position >= declaration.getStart(ownSource) && position < declaration.end;
      uses.push({ file, line, isImport, inside: inside || isPackageType || isAnother(token, declaration), from: callerAt(file, line) });
    };
    for (const symbol of service.findReferences(ownSource.fileName, name.getStart(ownSource)) ?? []) {
      // A use of a package type is no use of our object that happens to have a member of that name.
      const isPackageType = symbol.definition.fileName.includes('/node_modules/');
      for (const reference of symbol.references) {
        if (!reference.isDefinition) add(ts.getTokenAtPosition(program.getSourceFile(reference.fileName), reference.textSpan.start), isPackageType);
      }
    }
    for (const token of namedFrom.get(declaration) ?? []) add(token, false);
    return uses;
  }

  const details = { deadButUsed: [], notChecked: [], unknownFunctions: [], missingLinks: [], missingFileLevelLinks: [], wrongLinks: [], linksNotChecked: [] };
  const result = { highDeadCode: { checked: 0, reallyUsed: 0, notChecked: 0 }, functions: { real: 0, known: 0 },
    functionLinks: { real: 0, found: 0 }, fileLevelLinks: { real: 0, found: 0 }, reportedLinks: { checked: 0, wrong: 0, notChecked: 0 } };

  for (const symbol of dead) {
    if (symbol.confidence !== 'high' || !CODE.test(symbol.file)) continue;
    const node = byFile.get(symbol.file)?.find(item => item.name === symbol.name && item.startLine === symbol.line);
    const target = node && declarationOf(node);
    const place = `${symbol.file}:${symbol.line} ${symbol.name}`;
    if (!target) { result.highDeadCode.notChecked++; details.notChecked.push(place); continue; }
    const uses = usesOf(target).filter(use => !use.inside);
    result.highDeadCode.checked++;
    if (uses.length) { result.highDeadCode.reallyUsed++; details.deadButUsed.push(`${place} (used at ${uses[0].file}:${uses[0].line})`); }
  }

  // The compiler says which functions exist, so that one Depwire does not know counts as missing, with its links.
  const checked = new Set();
  const targets = [];
  for (const path of files) {
    const file = relativePath(path);
    if (!file.startsWith(scope) || /\.test\./.test(file)) continue;
    for (const target of functionsIn(program.getSourceFile(path))) {
      const lines = [target.declaration, target.name].map(item => lineOf(target.source, item.getStart(target.source)));
      // `module.exports = function () {}` has no name of its own. Depwire calls it "default".
      const isUnnamed = target.name.text === 'exports' && ts.isPropertyAccessExpression(target.name.parent) && ts.isIdentifier(target.name.parent.expression) && target.name.parent.expression.text === 'module';
      const plain = isUnnamed ? 'default' : target.name.text.replace(/^#/, '');
      const matches = (byFile.get(file) ?? []).filter(node => !checked.has(node.id) && node.name.replace(/^#/, '') === plain && node.startLine >= lines[0] && node.startLine <= lines[1]
        || ts.isVariableDeclaration(target.declaration) && !checked.has(node.id) && node.name === plain && node.startLine === lineOf(target.source, target.declaration.parent.parent.getStart(target.source)));
      const declaration = target.declaration;
      const first = ts.isAccessor(declaration) && (declaration.parent.members ?? declaration.parent.properties)
        .find(item => item !== declaration && ts.isAccessor(item) && item.pos < declaration.pos && item.name.getText() === declaration.name.getText());
      const half = first && !matches.length ? targets.find(item => item.target.declaration === first)?.node : undefined;
      if (half) otherHalf.set(half.id, [lines[0], lineOf(target.source, declaration.end)]);
      const node = matches[0] ?? half;
      if (node) checked.add(node.id);
      targets.push({ target, node, id: node?.id ?? `${file}:${lines[1]} ${target.name.text}` });
    }
  }
  // Functions that Depwire reports in a form not listed above, such as a method without a body.
  for (const node of graph.nodes) {
    if (!node.filePath.startsWith(scope) || !['function', 'method'].includes(node.kind) || !CODE.test(node.filePath)
      || node.name === 'constructor' || /\.test\./.test(node.filePath) || checked.has(node.id)) continue;
    const target = declarationOf(node);
    if (target) targets.push({ target: target, node, id: node.id, extra: true });
  }

  for (const { target, node, id, extra } of targets) {
    if (!extra) {
      result.functions.real++;
      if (node) result.functions.known++; else details.unknownFunctions.push(id);
    }
    const uses = usesOf(target);
    const reported = new Set(node ? (incoming.get(node.id) ?? []).filter(source => source !== node.id) : []);
    const real = new Map();
    for (const use of uses) {
      if (!use.isImport && !use.inside && use.from !== id) real.set(use.from, [...(real.get(use.from) ?? []), use]);
    }
    // A link from something smaller around the use, such as a variable's initial value, is more exact and also right.
    const isFound = (source, places) => reported.has(source)
      // `X.y = function` starts on the line that uses X, but X is used outside the function.
      || (nodes.has(source) && places.every(use => use.line === nodes.get(source).startLine) && [...reported].some(item => nodes.get(item).filePath === nodes.get(source).filePath && item.endsWith('::__file__')))
      || [...reported].some(item => {
      const from = nodes.get(item);
      return !item.endsWith('::__file__') && places.some(use => use.file === from.filePath && covers(from, use.line)
        && (source.endsWith('::__file__') || (from.startLine >= nodes.get(source).startLine && from.endLine <= nodes.get(source).endLine)));
    });
    for (const [source, places] of real) {
      const isFile = source.endsWith('::__file__');
      const group = isFile ? result.fileLevelLinks : result.functionLinks;
      group.real++;
      if (isFound(source, places)) group.found++;
      else (isFile ? details.missingFileLevelLinks : details.missingLinks).push(`${source} -> ${id}`);
    }
    for (const source of reported) {
      result.reportedLinks.checked++;
      const from = nodes.get(source);
      const isFile = source.endsWith('::__file__');
      if (!uses.some(use => use.file === from.filePath && (isFile || covers(from, use.line)))) {
        if (leadsTo(target, from, isFile)) continue;
        const unclear = isUntyped(target.name.text, from, isFile);
        result.reportedLinks[unclear ? 'notChecked' : 'wrong']++;
        details[unclear ? 'linksNotChecked' : 'wrongLinks'].push(`${source} -> ${id}`);
      }
    }
  }
  for (const list of Object.values(details)) list.sort();
  return { result, details };
}

function report(name, { result, details }) {
  const { highDeadCode: dead, functions, functionLinks: links, fileLevelLinks: fileLinks, reportedLinks: reported } = result;
  const percent = (part, whole) => (whole ? `${((100 * part) / whole).toFixed(1)}%` : 'none');
  console.log(`${name}
  "high" dead code that is really used: ${dead.reallyUsed} of ${dead.checked} (${dead.notChecked} not checked)
  real functions known:                ${functions.known} of ${functions.real} (${percent(functions.known, functions.real)})
  real links between functions found:   ${links.found} of ${links.real} (${percent(links.found, links.real)})
  real links from file level found:     ${fileLinks.found} of ${fileLinks.real} (${percent(fileLinks.found, fileLinks.real)})
  reported links that are wrong:        ${reported.wrong} of ${reported.checked} (${reported.notChecked} the compiler cannot follow)`);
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
      results[name] = { commit, ...measured.result, wrongAnswers: measured.details };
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
