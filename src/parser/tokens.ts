import type { TokenLanguage } from './token-languages.js';

/** A word, a mark, a number, a text, or a Ruby symbol such as `:name`. */
export interface Token {
  kind: 'word' | 'mark' | 'number' | 'text' | 'symbol';
  text: string;
  /** What a text with code in it begins with: `get_` in "get_#{name}". */
  head?: string;
  at: number;
  line: number;
  /** The code inside a text, as in `"${name}"`. */
  code?: Token[][];
  /** The `/** ... *\/` in front of it, in PHP, where it often holds the types. */
  doc?: string;
  /** For `#define name(params) ...`: where what it stands for ends. */
  define?: { name: string; params: string[]; end: number };
}

const MARK = /\.\.\.|\?->|\?\.\.|->|=>|:=|<-|==|!=|<=|&&|\|\||\?\?|\?:|\?\.|&\.|!!|!\.|:::|::|\.\.|[+\-*/%|&^]=|[^\s\w]/y;
const NUMBER = /\d[\w]*(?:\.\d[\w]*)?/y;
/** `"`, `'`, a backtick and `#`. */
const QUOTES = new Set([34, 39, 96, 35]);
const SPACE = /[^\S\n]+/y;

/** Splits code into words and marks. Comments are left out, and a text is one token with the code inside it. */
export function tokenize(source: string, language: TokenLanguage): Token[] {
  return new Tokenizer(source, language).run();
}

class Tokenizer {
  private at = 0;
  private line = 1;
  private doc: string | undefined;
  private defineEnd = -1;
  private heredocs: Array<{ end: RegExp; token: Token; isPlain: boolean }> = [];
  private readonly lineComment: RegExp | undefined;
  /** What a text, a comment or a special form can start with, so that other places need no further test. */
  private readonly is: (name: string) => boolean;

  constructor(private readonly source: string, private readonly language: TokenLanguage) {
    this.lineComment = language.lineComments.length ? new RegExp(`(?:${language.lineComments.map(item => item.replace(/^\/\/$/, '\\/\\/')).join('|')})[^\\n]*`, 'y') : undefined;
    this.is = name => language.name === name;
  }

  run(): Token[] {
    if (this.source.startsWith('#!')) this.skipLine();
    if (!this.is('php')) return this.scan();
    // Outside `<?php ... ?>` is a page, not code.
    const all: Token[] = [];
    while (this.at < this.source.length) {
      const open = /<\?(?:php\b|=)/g;
      open.lastIndex = this.at;
      const found = open.exec(this.source);
      if (!found) break;
      this.moveTo(open.lastIndex);
      all.push(...this.scan());
      all.push({ kind: 'mark', text: ';', at: this.at, line: this.line });
    }
    return all;
  }

  private match(pattern: RegExp): RegExpExecArray | null {
    pattern.lastIndex = this.at;
    return pattern.exec(this.source);
  }

  private moveTo(end: number): void {
    for (let next = this.source.indexOf('\n', this.at); next >= 0 && next < end; next = this.source.indexOf('\n', next + 1)) this.line++;
    this.at = end;
  }

  private skipLine(): void {
    const end = this.source.indexOf('\n', this.at);
    this.at = end < 0 ? this.source.length : end;
  }

  /** Reads until the end, or until a closing mark that was not opened here. */
  private scan(inside = false): Token[] {
    const { source, language } = this;
    const tokens: Token[] = [];
    let depth = 0;
    const isRuby = this.is('ruby');
    while (this.at < source.length) {
      if (this.defineEnd >= 0 && this.at >= this.defineEnd) { tokens.push({ kind: 'mark', text: ';', at: this.at, line: this.line }); this.defineEnd = -1; }
      const code = source.charCodeAt(this.at);
      if (code === 32 || code === 9) { this.at++; continue; }
      if (code !== 10 && (code < 33 || code > 127)) { const space = this.match(SPACE); if (space) { this.at += space[0].length; continue; } }
      // Most of the code is words, and no comment begins with a letter. A text can, as in `r"..."`.
      if (!isRuby && ((code > 96 && code < 123) || (code > 64 && code < 91) || code === 95)) {
        const word = this.match(language.word);
        if (word && !QUOTES.has(source.charCodeAt(this.at + word[0].length))) { this.addWord(tokens, word[0]); continue; }
      }
      const char = source[this.at];
      if (char === '\n') {
        this.line++;
        this.at++;
        if (this.heredocs.length) this.readHeredocs();
        if (this.is('ruby') && source.startsWith('=begin', this.at)) {
          const end = source.indexOf('\n=end', this.at);
          this.moveTo(end < 0 ? source.length : end + 5);
          this.skipLine();
        } else if (this.is('ruby') && source.startsWith('__END__', this.at)) this.at = source.length;
        continue;
      }
      if (this.is('php') && source.startsWith('?>', this.at)) { this.at += 2; break; }
      if (this.skipComment() || this.skipDirective(tokens)) continue;
      const text = this.readText(tokens.at(-1));
      if (text) {
        // `"%||%" <- function(a, b) ...` names a function.
        if (this.is('r') && text.line === this.line && /[ \t]*(?:<-|=(?!=))/y.test(source.slice(this.at, this.at + 40)) && this.at - text.at > 2) { text.kind = 'word'; text.text = source.slice(text.at + 1, this.at - 1); }
        tokens.push(text);
        continue;
      }
      const start = { at: this.at, line: this.line };
      const word = this.match(language.word);
      if (word) { this.addWord(tokens, word[0]); continue; }
      const number = this.match(NUMBER);
      if (number) {
        this.at += number[0].length;
        tokens.push({ kind: 'number', text: number[0], ...start });
        continue;
      }
      const mark = this.match(MARK);
      if (!mark) { this.at++; continue; }
      if (inside) {
        if ('([{'.includes(mark[0])) depth++;
        else if (')]}'.includes(mark[0]) && depth-- === 0) return tokens;
      }
      this.at += mark[0].length;
      tokens.push({ kind: 'mark', text: mark[0], ...start, ...this.doc ? { doc: this.doc } : {} });
      this.doc = undefined;
    }
    return tokens;
  }

  private addWord(tokens: Token[], word: string): void {
    const token: Token = { kind: 'word', text: word[0] === '`' ? word.slice(1, -1) : word.startsWith('r#') ? word.slice(2) : word, at: this.at, line: this.line };
    this.at += word.length;
    if (this.doc) { token.doc = this.doc; this.doc = undefined; }
    tokens.push(token);
  }

  private skipComment(): boolean {
    const comment = this.lineComment && this.match(this.lineComment);
    if (comment) { this.at += comment[0].length; return true; }
    for (const [open, close, isNested] of this.language.blockComments) {
      if (!this.source.startsWith(open, this.at)) continue;
      let end = this.at + open.length;
      for (let depth = 1; depth > 0;) {
        const next = this.source.indexOf(close, end);
        if (next < 0) { end = this.source.length; break; }
        const inner = isNested ? this.source.indexOf(open, end) : -1;
        if (inner >= 0 && inner < next) { depth++; end = inner + open.length; } else { depth--; end = next + close.length; }
      }
      if (this.is('php') && this.source.startsWith('/**', this.at)) this.doc = this.source.slice(this.at, end);
      this.moveTo(end);
      return true;
    }
    return false;
  }

  /** `#include`, `#if` and so on. What `#define` stands for is code. */
  private skipDirective(tokens: Token[]): boolean {
    if (this.source[this.at] !== '#' || tokens.at(-1)?.line === this.line) return false;
    if (this.language.family === 'c') {
      const define = this.match(/#\s*define\s+(\w+)(?:\(([^)]*)\))?/y);
      if (define) {
        const end = /(?:[^\\\n]|\\[^])*/y;
        end.lastIndex = this.at;
        this.defineEnd = end.exec(this.source) ? end.lastIndex : this.source.length;
        tokens.push({ kind: 'mark', text: '#define', at: this.at, line: this.line, define: { name: define[1], params: define[2]?.match(/\w+/g) ?? [], end: this.defineEnd } });
        this.moveTo(this.at + define[0].length);
        return true;
      }
      const condition = this.match(/#\s*(?:if|elif)\b/y);
      if (condition) {
        // Its end is no part of the line below it.
        const end = this.source.indexOf('\n', this.at);
        this.defineEnd = end < 0 ? this.source.length : end;
        this.at += condition[0].length;
        return true;
      }
      if (this.match(/#\s*[a-z]/y)) { this.skipLine(); return true; }
    } else if (this.is('csharp') || this.is('swift')) {
      if (this.match(/#(?:if|elif|elseif|else|endif|region|endregion|pragma|nullable|define|undef|error|warning|line|sourceLocation)\b/y)) { this.skipLine(); return true; }
    }
    return false;
  }

  private readText(before: Token | undefined): Token | undefined {
    if (this.is('ruby')) {
      const special = this.readRuby(before);
      if (special) return special;
    }
    for (const rule of this.language.texts) {
      const open = this.match(rule.open);
      if (!open) continue;
      const token: Token = { kind: 'text', text: '', at: this.at, line: this.line };
      this.moveTo(this.at + open[0].length);
      const first = this.at;
      let close = typeof rule.close === 'string' ? rule.close : rule.close(open);
      if (close[0] === '\n') {
        // PHP's `<<<END` ends at the first line that begins with END, after any spaces.
        const last = new RegExp(`\\n[ \\t]*${close.slice(1)}\\b`, 'g');
        last.lastIndex = first - 1;
        close = last.exec(this.source)?.[0] ?? close;
      }
      const end = this.readUntil(token, close, rule.escape, typeof rule.code === 'function' ? rule.code(open) : rule.code, rule.dollar, rule.oneLine);
      if (rule.braces) this.readBraces(token, first, end);
      if (!token.code && end - first < 80) token.text = this.source.slice(first, end);
      return token;
    }
    return undefined;
  }

  private readBraces(token: Token, first: number, end: number): void {
    if (this.source.indexOf('{', first) >= end || this.source.indexOf('{', first) < 0) return;
    for (const match of this.source.slice(first, end).matchAll(/\{\{|\{(?:([A-Za-z_]\w*)|\d*)(?::([^{}]*))?\}/g)) {
      const names = [match[1], ...[...(match[2] ?? '').matchAll(/([A-Za-z_]\w*)\$/g)].map(item => item[1])];
      for (const name of names) if (name) (token.code ??= []).push([{ kind: 'word', text: name, at: token.at, line: token.line }]);
    }
  }

  /** Moves past the end of a text, and keeps the code inside it. Returns where its content ends. */
  private readUntil(token: Token, close: string, escape = false, code?: string, dollar = false, oneLine = false, open = ''): number {
    const { source } = this;
    let depth = 0;
    while (this.at < source.length) {
      const char = source[this.at];
      if (code?.[0] === '\\' && source.startsWith(code, this.at)) { this.readCode(token, code); continue; }
      if (escape && char === '\\') { this.moveTo(Math.min(source.length, this.at + 2)); continue; }
      if (open && char === open) { depth++; this.at++; continue; }
      // `""` is one quote in C#'s `@"..."`.
      if (!escape && close === '"' && source.startsWith('""', this.at) && this.is('csharp')) { this.at += 2; continue; }
      if (source.startsWith(close, this.at)) {
        if (depth-- > 0) { this.at++; continue; }
        const end = this.at;
        this.moveTo(this.at + close.length);
        return end;
      }
      if (char === '\n') {
        if (oneLine) return this.at;
        this.line++;
        this.at++;
        continue;
      }
      if (code && source.startsWith(code, this.at)) {
        // `{{` is a brace in C#.
        if (code === '{' && source[this.at + 1] === '{') this.at += 2; else this.readCode(token, code);
        continue;
      }
      if (dollar && char === '$') {
        const name = this.match(/\$([A-Za-z_]\w*)(?:->([A-Za-z_]\w*))?/y);
        if (name) {
          const isPhp = this.is('php');
          const inner: Token[] = [{ kind: 'word', text: isPhp ? `$${name[1]}` : name[1], at: this.at, line: this.line }];
          if (isPhp && name[2]) inner.push({ kind: 'mark', text: '->', at: this.at, line: this.line }, { kind: 'word', text: name[2], at: this.at, line: this.line });
          (token.code ??= []).push(inner);
          this.at += isPhp || !name[2] ? name[0].length : name[1].length + 1;
          continue;
        }
      }
      this.at++;
    }
    return this.at;
  }

  private readCode(token: Token, open: string): void {
    if (!token.code && ['ruby', 'php'].includes(this.language.name)) token.head = /\w*$/.exec(this.source.slice(Math.max(0, this.at - 40), this.at))![0];
    // PHP's `{$name}` opens with the name itself.
    this.at += open === '{$' ? 1 : open.length;
    const inner = this.scan(true);
    (token.code ??= []).push(inner);
    this.at++;
  }

  // ── Ruby ─────────────────────────────────────────────────

  /** `n = 4; n /size`: after a variable, Ruby reads a sign and not the start of a text. */
  private isRubyVariable(word: Token): boolean {
    if (!/^[a-z_]\w*$/.test(word.text)) return false;
    const start = Math.max(0, this.source.lastIndexOf('def ', word.at), word.at - 5000);
    return new RegExp(`(?<![\\w.@$:])${word.text}\\s*(?:[-+*/|&]|\\|\\||&&)?=(?![=~>])|\\|[^|\\n]*\\b${word.text}\\b[^|\\n]*\\||^def [^\\n]*[(,\\s*&]${word.text}\\b`).test(this.source.slice(start, word.at));
  }

  private readRuby(before: Token | undefined): Token | undefined {
    const { source } = this;
    const start = { at: this.at, line: this.line };
    const symbol = this.match(/:(?:"([^"\n]*)"|([A-Za-z_]\w*[?!=]?(?![=~>])|[A-Za-z_]\w*|\[\]=?|<=>|===?|=~|![=~]?|<<|>>|[<>]=?|\*\*?|[+-]@?|[/%^&|~]))/y);
    if (symbol && source[this.at - 1] !== ':' && !(before && /[\w)\]]/.test(source[this.at - 1]) && before.kind !== 'mark')) {
      this.at += symbol[0].length;
      return { kind: 'symbol', text: symbol[1] ?? symbol[2], ...start };
    }
    const isValue = before !== undefined && (before.kind === 'number' || before.kind === 'text' || before.kind === 'symbol'
      || (before.kind === 'word' ? !RUBY_BEFORE_VALUE.has(before.text) 
        : ')]}'.includes(before.text) && !(source[this.at] === '/' && before.line < this.line && !/\s/.test(source[this.at + 1] ?? ' ') && /^\s*$/.test(source.slice(source.lastIndexOf('\n', this.at - 1) + 1, this.at)))));
    const hasSpace = /\s/.test(source[this.at - 1] ?? ' ') && !/\s/.test(source[this.at + 1] ?? ' ');
    const canBeText = !isValue || (before!.kind === 'word' && hasSpace && !('/%<'.includes(source[this.at]) && before!.line === this.line && this.isRubyVariable(before!)));
    const char = source[this.at];
    // `def /(other)` and `a./(b)`
    if (before?.text === 'def' || (before?.text === '.' && before.kind === 'mark')) return undefined;
    if (char === '<' && canBeText) {
      const heredoc = this.match(/<<([~-]?)(["'`]?)([A-Z_a-z]\w*)\2/y);
      if (heredoc && (heredoc[1] || heredoc[2] || /^[A-Z]/.test(heredoc[3]) || new RegExp(`\\n${heredoc[3]}\\r?(?:\\n|$)`).test(source.slice(this.at, this.at + 20000)))) {
        const token: Token = { kind: 'text', text: '', ...start };
        this.at += heredoc[0].length;
        this.heredocs.push({ end: new RegExp(`^${heredoc[1] ? '[ \\t]*' : ''}${heredoc[3]}\\r?$`, 'gm'), token, isPlain: heredoc[2] === "'" });
        return token;
      }
    }
    if (char === '/' && canBeText) {
      const token: Token = { kind: 'text', text: '', ...start };
      this.at++;
      this.readUntil(token, '/', true, '#{');
      return token;
    }
    if (char === '%' && canBeText) {
      const open = this.match(/%([qQwWiIrxs]?)([([{<|!/])/y);
      if (open) {
        const token: Token = { kind: 'text', text: '', ...start };
        this.at += open[0].length;
        const close = ({ '(': ')', '[': ']', '{': '}', '<': '>' } as Record<string, string>)[open[2]] ?? open[2];
        this.readUntil(token, close, true, /[qwis]/.test(open[1]) ? undefined : '#{', false, false, close === open[2] ? '' : open[2]);
        return token;
      }
    }
    return undefined;
  }

  private readHeredocs(): void {
    for (const { end, token, isPlain } of this.heredocs.splice(0)) {
      end.lastIndex = this.at;
      const found = end.exec(this.source);
      const stop = found ? found.index : this.source.length;
      if (isPlain) this.moveTo(stop);
      while (this.at < stop) {
        const code = this.source.indexOf('#{', this.at);
        if (code < 0 || code >= stop) { this.moveTo(stop); break; }
        this.moveTo(code);
        this.readCode(token, '#{');
      }
      this.moveTo(Math.max(this.at, found ? end.lastIndex : stop));
    }
  }
}

const RUBY_BEFORE_VALUE = new Set(['if', 'elsif', 'unless', 'while', 'until', 'when', 'in', 'and', 'or', 'not', 'return', 'then', 'do', 'else', 'puts', 'yield']);
