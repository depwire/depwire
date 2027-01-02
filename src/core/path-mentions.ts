import { readdirSync, readFileSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, posix } from 'node:path';
import { compareCanonical } from '../graph/order.js';

const LEFT_OUT = new Set(['.git', '.depwire', 'node_modules', '.next', '.nuxt', '.svelte-kit', '.turbo', '.cache', '.venv', 'venv',
  '__pycache__', '.gradle', 'coverage', 'Pods']);
const SCRIPT = /\.(?:tsx?|jsx?|[cm][jt]s)$/;
const DECLARATION = /\.d\.[cm]?ts$/;
/** Files with import statements. A path counts there when it stands in quotes, outside a comment. */
const CODE = /\.(?:[cm]?[jt]sx?|py|go|rs|c|h|cc|cpp|cxx|hpp|hh|hxx|cs|java|kts?|php|swift|mojo|rb|dart|[rR])$/;
/** Files that can name another file without quotes: pages, components, settings and scripts. */
const OTHER = /(?:\.(?:vue|svelte|astro|html?|ejs|hbs|pug|erb|twig|liquid|json[c5]?|ya?ml|toml|xml|ini|cfg|conf|env|sh|bash|zsh|ps1|bat|cmd|mk|gradle|csproj|sln|cmake|properties|css|scss|less|sql|graphql|proto|ipynb|Rmd|rmd|rake|gemspec|ru)|(?:^|\/)(?:Makefile|Dockerfile[^/]*|Procfile|Gemfile|Rakefile|Podfile|Jenkinsfile|CMakeLists\.txt))$/;
/** Written by a tool from the sources, so a path in it is no use of its own. */
const GENERATED = /(?:\.map|\.tsbuildinfo|\.min\.js|(?:^|\/)(?:package-lock\.json|npm-shrinkwrap\.json|composer\.lock|pnpm-lock\.yaml))$/;
const MODULE = /\.(?:py|java|kt)$/;
const MOST_BYTES = 2_000_000;
const BUILTIN = new Set(builtinModules);

/** What a script extension in an import can stand for. */
const FAMILIES: Record<string, RegExp> = { '.js': /\.(?:[jt]sx?)$/, '.jsx': /\.[jt]sx$/, '.mjs': /\.m[jt]s$/, '.cjs': /\.c[jt]s$/ };

interface Target { path: string; bare: string; folder: string | null; words: string[] }

function describeTarget(path: string): Target {
  const bare = path.replace(/\.[^./]+$/, '');
  const stem = posix.basename(bare);
  const folder = stem === 'index' || stem === '__init__' || stem === 'mod' ? posix.dirname(path) : null;
  return { path, bare, folder, words: folder && folder !== '.' ? [stem, posix.basename(folder)] : [stem] };
}

/** Whether a written path, already joined to a folder, is the target. */
function isTarget(written: string, target: Target): boolean {
  if (written === target.path || (target.folder !== null && written === target.folder)) return true;
  const extension = /\.[^./]+$/.exec(written)?.[0];
  if (!extension) return written === target.bare;
  if (written === target.bare) return true;
  return !!FAMILIES[extension]?.test(target.path) && written.slice(0, -extension.length) === target.bare;
}
/** The same for a path whose first folder is not known, such as `src/a` or `@/a`. */
function endsTarget(written: string, target: Target): boolean {
  const segments = target.path.split('/');
  const depth = written.split('/').length;
  for (const length of target.folder === null ? [depth] : [depth, depth + 1]) {
    if (length > segments.length) continue;
    const skip = segments.length - length;
    const cut = (path: string) => path.split('/').slice(skip).join('/');
    if (isTarget(written, { ...target, path: cut(target.path), bare: cut(target.bare),
      folder: target.folder !== null && length === depth + 1 ? cut(target.folder) : null })) return true;
  }
  return false;
}

/** A module or class written with dots in a setting or text, such as `app.tasks:run` or `com.acme.Main`. */
function namesModule(written: string, end: number, word: string, target: Target): boolean {
  const names = written.slice(0, end).split('.');
  if (names.at(-1) !== word || !names.every(name => /^\w+$/.test(name)) || /\w/.test(written[end] ?? '')) return false;
  if (names.length < 2 && !/^:\w/.test(written.slice(end))) return false;
  const path = target.folder !== null && word !== '__init__' ? target.folder : target.bare;
  return `/${path}`.endsWith(`/${names.join('/')}`);
}

function globPattern(glob: string): RegExp {
  const source = glob.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*\*\/|\*\*|\*|\?|\{([^}]*)\}/g, (part, list?: string) =>
    list !== undefined ? `(?:${list.split(',').map(item => item.replaceAll('*', '[^/]*')).join('|')})`
      : part === '**/' ? '(?:.*/)?' : part === '**' ? '.*' : part === '*' ? '[^/]*' : '[^/]');
  return new RegExp(`^${source}$`);
}

/** `import.meta.glob` and `require.context` load files by pattern or folder. */
function loadsByPattern(text: string, file: string, target: Target): boolean {
  const folder = posix.dirname(file);
  for (const [, list] of text.matchAll(/import\.meta\.glob(?:Eager)?\s*(?:<[^(]*>)?\(\s*(\[[^\]]*\]|(?:'[^']*'|"[^"]*"|`[^`]*`))/g)) {
    for (const [, glob] of list.matchAll(/['"`]([^'"`]*)['"`]/g)) {
      if (glob.startsWith('!')) continue;
      if (glob.startsWith('.')) { if (globPattern(posix.join(folder, glob)).test(target.path)) return true; }
      else if (globPattern(`**/${glob.replace(/^(?:[@~#$][^/]*)?\//, '')}`).test(target.path)) return true;
    }
  }
  for (const [, , written] of text.matchAll(/require\.context\(\s*(['"`])([^'"`]*)\1/g)) {
    const base = written.startsWith('.') ? posix.join(folder, written) : written.replace(/^(?:[@~#$][^/]*)?\//, '');
    const inside = base.replace(/\/$/, '');
    if (inside === '.' || target.path.startsWith(`${inside}/`) || (!written.startsWith('.') && target.path.includes(`/${inside}/`))) return true;
  }
  return false;
}

function namesTarget(text: string, file: string, target: Target, packages: Set<string>, resolved: (specifier: string) => boolean): boolean {
  const quotedOnly = CODE.test(file);
  const folder = posix.dirname(file);
  for (const word of target.words) {
    for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + word.length)) {
      let start = at; let end = at + word.length;
      while (start > 0 && !/[\s'"`()<>,;=|&{}[\]]/.test(text[start - 1])) start--;
      while (end < text.length && !/[\s'"`()<>,;=|&{}[\]]/.test(text[end])) end++;
      const quoted = /['"`]/.test(text[start - 1] ?? '') && text[end] === text[start - 1];
      const line = text.slice(text.lastIndexOf('\n', start) + 1, start);
      if (quotedOnly && (!quoted || /^\s*(?:\/\/(?!\/)|\*|\/\*|#(?!include|\[))/.test(line) && !/import\($/.test(line.slice(0, -1)))) continue;
      const whole = text.slice(start, end);
      const written = whole.replace(/^file:\/\//, '').replace(/(?!^)[?#].*$/, '').replaceAll('\\', '/').replace(/[:.]+$/, '');
      if (MODULE.test(target.path) && namesModule(whole, at - start + word.length, word, target)) return true;
      if (!written || /^[a-z]+:\/\//.test(written) || resolved(whole)) continue;
      if (/^\.\.?(?:\/|$)/.test(written)) {
        if (isTarget(posix.join(folder, written).replace(/\/$/, ''), target)) return true;
        if (!quotedOnly && isTarget(posix.join(written).replace(/\/$/, ''), target)) return true;
        continue;
      }
      const head = /^(?:[@~#$][^/]*)?\//.exec(written);
      const scope = written.startsWith('@') ? written.split('/').slice(0, 2).join('/') : written.split('/')[0];
      if (!written.startsWith('/') && packages.has(scope)) continue;
      const path = (head ? written.slice(head[0].length) : written).replace(/\/$/, '');
      if (!path) continue;
      const alone = !path.includes('/') && !head;
      if (alone && !/\.[^./]+$/.test(path)) {
        // A bare word is a path only where something is imported, as with `baseUrl`.
        if (!quoted || BUILTIN.has(path) || !/(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire[\w.]*\(\s*)$/.test(text.slice(Math.max(0, start - 30), start - 1))) continue;
      }
      if (endsTarget(path, target)) return true;
    }
  }
  return false;
}

/**
 * Files that name one of the removed paths, outside the links that the parsers follow. Every text
 * file is searched: hidden and build folders, pages, settings and scripts too.
 */
export function findPathMentions(removed: string[], root: string, replaced: Map<string, string | null>,
  resolved: (file: string, specifier: string) => boolean): Map<string, string[]> {
  const targets = removed.map(describeTarget);
  const found = new Map<string, string[]>(removed.map(path => [path, []]));
  const texts: [string, string][] = [];
  const packages = new Set<string>();
  const words = [...new Set(targets.flatMap(target => target.words))].map(word => Buffer.from(word));
  const read = (file: string, text: string) => {
    if (posix.basename(file) === 'package.json') {
      try {
        const manifest = JSON.parse(text);
        for (const key of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'])
          for (const name of Object.keys(manifest?.[key] ?? {})) packages.add(name);
      } catch { /* not a manifest that can be read */ }
    }
    texts.push([file, text]);
  };
  const walk = (folder: string) => {
    for (const entry of readdirSync(join(root, folder), { withFileTypes: true })) {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { if (!LEFT_OUT.has(entry.name)) walk(path); continue; }
      if (!entry.isFile() || replaced.has(path) || GENERATED.test(path) || !(CODE.test(path) || OTHER.test(path))) continue;
      if (statSync(join(root, path)).size > MOST_BYTES) continue;
      const bytes = readFileSync(join(root, path));
      if (entry.name === 'package.json' || words.some(word => bytes.includes(word)) || bytes.includes('import.meta.glob') || bytes.includes('require.context'))
        read(path, bytes.toString('utf8'));
    }
  };
  walk('');
  for (const [path, text] of replaced) if (text !== null && !GENERATED.test(path) && (CODE.test(path) || OTHER.test(path))) read(path, text);
  for (const target of targets) for (const [file, text] of texts) {
    if ((SCRIPT.test(target.path) && !DECLARATION.test(target.path) && loadsByPattern(text, file, target))
      || namesTarget(text, file, target, packages, specifier => resolved(file, specifier))) found.get(target.path)!.push(file);
  }
  for (const files of found.values()) files.sort(compareCanonical);
  return found;
}
