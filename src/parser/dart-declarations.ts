import type { SymbolNode } from './types.js';
import { TOKEN_LANGUAGES } from './token-languages.js';
import { tokenize, type Token } from './tokens.js';

const DART = TOKEN_LANGUAGES.find(language => language.name === 'dart')!;
const CLASS_WORDS = new Set(['abstract', 'sealed', 'base', 'final', 'interface', 'mixin', 'macro', 'augment']);
const MEMBER_WORDS = new Set(['static', 'external', 'abstract', 'covariant', 'late', 'final', 'const', 'var', 'factory', 'augment']);
const CLOSES: Record<string, string> = { '(': ')', '[': ']', '{': '}' };

/** Finds what a Dart file declares. A declaration can take any number of lines. */
export function readDartDeclarations(source: string, filePath: string): SymbolNode[] {
  const reader = new Reader(tokenize(source, DART), filePath);
  reader.readAll();
  return reader.symbols;
}

class Reader {
  readonly symbols: SymbolNode[] = [];
  private readonly ids = new Set<string>();

  constructor(private readonly tokens: Token[], private readonly filePath: string) {}

  readAll(): void { this.readMembers(0, this.tokens.length, undefined); }

  private text(index: number): string {
    const token = this.tokens[index];
    return token && token.kind !== 'text' ? token.text : '';
  }

  private isWord(index: number): boolean { return this.tokens[index]?.kind === 'word'; }

  /** The index after the bracket that closes the one here. */
  private after(index: number): number {
    const open = this.text(index);
    const close = CLOSES[open];
    for (let at = index, depth = 0; at < this.tokens.length; at++) {
      const text = this.text(at);
      if (text === open) depth++;
      else if (text === close && --depth === 0) return at + 1;
    }
    return this.tokens.length;
  }

  private afterGeneric(index: number): number {
    if (this.text(index) !== '<') return index;
    for (let at = index, depth = 0; at < this.tokens.length; at++) {
      const text = this.text(at);
      if (text === '<') depth++;
      else if (text === '>' && --depth === 0) return at + 1;
      else if (text === '(' || text === '{' || text === '[') at = this.after(at) - 1;
      else if (text === ';') break;
    }
    return index + 1;
  }

  private add(name: string, kind: SymbolNode['kind'], first: number, last: number, owner?: string, path = name): void {
    const id = `${this.filePath}::${owner ? `${owner}.` : ''}${path}`;
    // A getter and a setter are one property.
    if (this.ids.has(id)) return;
    this.ids.add(id);
    this.symbols.push({
      id, name, kind, filePath: this.filePath, exported: !path.startsWith('_') && !name.startsWith('_'),
      startLine: this.tokens[first].line, endLine: this.tokens[Math.min(last, this.tokens.length - 1)].line,
      ...(owner ? { scope: owner } : {}),
    });
  }

  private readMembers(start: number, end: number, owner: string | undefined): void {
    for (let at = start; at < end;) at = Math.max(at + 1, this.readMember(at, end, owner));
  }

  /** Reads one declaration, and returns the index after it. */
  private readMember(start: number, end: number, owner: string | undefined): number {
    let at = start;
    while (this.text(at) === '@') {
      at += 2;
      while (this.text(at) === '.') at += 2;
      at = this.afterGeneric(at);
      if (this.text(at) === '(') at = this.after(at);
    }
    if (!owner) {
      if (['import', 'export', 'part', 'library'].includes(this.text(at))) return this.statementEnd(at, end);
      const read = this.readType(at, end);
      if (read !== undefined) return read;
    }
    const first = at;
    if (owner && this.text(at) === 'this' && [':', '{', ';'].includes(this.text(at + 1))) {
      // `this : super(...);` is the rest of a constructor that stands in the head of the class.
      for (at++; at < end && this.text(at) !== ';' && this.text(at) !== '{';) at = ['(', '['].includes(this.text(at)) ? this.after(at) : at + 1;
      return this.text(at) === '{' ? this.after(at) : at + 1;
    }
    while (MEMBER_WORDS.has(this.text(at)) && this.isWord(at + 1)) at++;
    // What comes before the name is a type, which can have brackets of its own.
    for (let name = -1; at < end; at++) {
      const text = this.text(at);
      if (text === '<') { at = this.afterGeneric(at) - 1; continue; }
      if (text === 'operator' && owner && !this.isWord(at + 1)) {
        while (at < end && this.text(at) !== '(') at++;
        return this.bodyEnd(at, end);
      }
      if ((text === 'get' || text === 'set') && this.isWord(at + 1) && ['=>', '{', ';', '(', 'async', 'sync'].includes(this.text(at + 2))) {
        const last = this.bodyEnd(at + 2, end);
        this.add(this.text(at + 1), owner ? 'property' : 'function', first, last - 1, owner);
        return last;
      }
      if (text === '(') {
        // `(int, int) f()` and `int Function(int) f`
        if (name < 0 || this.text(at - 1) === 'Function' || this.text(name) === 'Function') { at = this.after(at) - 1; continue; }
        const last = this.bodyEnd(at, end);
        const word = this.text(name);
        const isNamed = this.text(name - 1) === '.';
        if (owner && (word === owner || (isNamed && this.text(name - 2) === owner))) {
          const isFactory = this.text(first) === 'factory' || this.text(first + 1) === 'factory';
          const part = isNamed ? word : isFactory ? 'factory' : 'constructor';
          this.add(isNamed || isFactory ? `${owner}.${part}` : owner, 'method', first, last - 1, owner, part);
        } else this.add(word, owner ? 'method' : 'function', first, last - 1, owner);
        return last;
      }
      if (text === '=' || text === ';' || text === ',') {
        const last = this.statementEnd(at, end);
        if (name >= first) this.readFields(first, name, last, owner);
        return last;
      }
      if (text === '{' || text === '}' || text === '=>') return text === '{' ? this.after(at) : at + 1;
      if (this.isWord(at)) name = at;
    }
    return end;
  }

  /** `a = 1, b = 2;` */
  private readFields(first: number, name: number, last: number, owner: string | undefined): void {
    const words = [first, first + 1, first + 2].map(index => this.text(index));
    const kind = owner ? 'property' : words.includes('const') || words.includes('final') ? 'constant' : 'variable';
    this.add(this.text(name), kind, first, last - 1, owner);
    for (let at = name + 1; at < last; at++) {
      const text = this.text(at);
      if (text === '(' || text === '[' || text === '{') at = this.after(at) - 1;
      else if (text === '<') at = this.afterGeneric(at) - 1;
      else if (text === ',' && this.isWord(at + 1) && ['=', ',', ';'].includes(this.text(at + 2))) this.add(this.text(at + 1), kind, at + 1, last - 1, owner);
    }
  }

  private readType(start: number, end: number): number | undefined {
    let at = start;
    while (CLASS_WORDS.has(this.text(at)) && (CLASS_WORDS.has(this.text(at + 1)) || this.text(at + 1) === 'class')) at++;
    const word = this.text(at);
    if (!['class', 'mixin', 'enum', 'extension', 'typedef'].includes(word) || !this.isWord(at + 1)) return undefined;
    if (word === 'typedef') {
      const last = this.statementEnd(at, end);
      let name = at + 1;
      if (this.text(this.afterGeneric(name + 1)) !== '=') {
        // `typedef int Step(int x);`
        name = -1;
        for (let item = at + 1; item < last; item++) {
          if (this.text(item) === '<') { item = this.afterGeneric(item) - 1; continue; }
          if (this.text(item) === '(') { if (name >= 0) break; item = this.after(item) - 1; continue; }
          if (this.isWord(item)) name = item;
        }
      }
      if (name >= 0) this.add(this.text(name), 'type_alias', start, last - 1);
      return last;
    }
    let name = at + 1;
    if (word === 'extension' && this.text(name) === 'type') { name++; if (this.text(name) === 'const') name++; }
    let open = name + 1;
    while (open < end && this.text(open) !== '{' && this.text(open) !== ';') open = this.text(open) === '(' ? this.after(open) : open + 1;
    const last = this.text(open) === '{' ? this.after(open) : open + 1;
    if (word === 'extension' && this.text(name) === 'on') {
      // An extension without a name can only be used in its own file.
      this.readMembers(open + 1, last - 1, undefined);
      return last;
    }
    const owner = this.text(name);
    this.add(owner, word === 'enum' ? 'enum' : 'class', start, last - 1);
    let body = open + 1;
    if (word === 'enum') body = this.readEnumValues(body, last - 1, owner);
    this.readMembers(body, last - 1, owner);
    return last;
  }

  private readEnumValues(start: number, end: number, owner: string): number {
    for (let at = start; at < end; at++) {
      const text = this.text(at);
      if (text === ';') return at + 1;
      if (text === '@') { at++; continue; }
      if (text === '(') { at = this.after(at) - 1; continue; }
      if (text === '<') { at = this.afterGeneric(at) - 1; continue; }
      if (this.isWord(at) && this.text(at - 1) !== '.') this.add(text, 'constant', at, at, owner);
    }
    return end;
  }

  private statementEnd(index: number, end: number): number {
    for (let at = index; at < end; at++) {
      const text = this.text(at);
      if (text === ';') return at + 1;
      if (text === '(' || text === '[' || text === '{') at = this.after(at) - 1;
    }
    return end;
  }

  /** The index after the body of a function, from its parameters on. */
  private bodyEnd(index: number, end: number): number {
    let isSetting = false;
    for (let at = index; at < end; at++) {
      const text = this.text(at);
      if (text === ';') return at + 1;
      // `A(int b) : c = b { ... }`
      if (text === ':') isSetting = true;
      if (!isSetting && (text === '=>' || text === '=')) return this.statementEnd(at, end);
      // In `A() : map = {} { ... }` the first braces are a value.
      if (text === '{' && !['=', ',', '(', '?', ':', '=>', '??', '>'].includes(this.text(at - 1))) return this.after(at);
      if (text === '(' || text === '[' || text === '{') at = this.after(at) - 1;
    }
    return end;
  }
}
