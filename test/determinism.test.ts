import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateDocs } from '../src/docs/index.js';
import { buildGraph } from '../src/graph/index.js';
import { compareCanonical, compareSearchResults, formatNumber, formatUtcDate } from '../src/graph/order.js';
import { getArchitectureSummary } from '../src/graph/queries.js';
import { parseProject } from '../src/parser/index.js';
import { getCommitLog } from '../src/temporal/git.js';
import { sampleCommits } from '../src/temporal/sampler.js';
import { loadCommitSnapshot, saveSnapshot } from '../src/temporal/snapshots.js';

const dirs: string[] = [];
const zone = process.env.TZ;
afterEach(() => {
  if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'depwire-order-'));
  dirs.push(dir);
  return dir;
}

describe('text order and format', () => {
  it('sorts by code point, whatever the language', () => {
    expect(['ycell', 'ärger', 'icell', 'Zebra', 'apple', 'a', '😀', '\uE000'].sort(compareCanonical))
      .toEqual(['Zebra', 'a', 'apple', 'icell', 'ycell', 'ärger', '\uE000', '😀']);
    expect(compareCanonical('same', 'same')).toBe(0);
  });

  it('writes numbers and dates one way', () => {
    expect([0, 999, 1000, 6684, 1234567, 5.1, -1234.5678, undefined].map(formatNumber))
      .toEqual(['0', '999', '1,000', '6,684', '1,234,567', '5.1', '-1,234.568', '0']);
    expect(formatUtcDate('2026-02-01T01:30:00+04:00')).toBe('2026-01-31');
  });

  it('orders equal search results by place', () => {
    const at = (name: string, filePath: string, startLine: number) => ({ name, filePath, startLine, id: `${filePath}::${name}` });
    const expected = [at('get', 'z.ts', 1), at('getA', 'a.ts', 2), at('getA', 'a.ts', 9), at('getA', 'b.ts', 1), at('forget', 'a.ts', 1)];
    expect([...expected].reverse().sort(compareSearchResults('GET'))).toEqual(expected);
  });

  it('keeps language- and zone-dependent calls out of the source', () => {
    const banned = /\.localeCompare\(|\.toLocale\w*\(|\bIntl\.|\.get(FullYear|Month|Date|Day|Hours)\(/;
    const hits: string[] = [];
    // The visual pages in viz/public run in the reader's browser and are outside the contract.
    for (const entry of readdirSync('src', { recursive: true, encoding: 'utf8' })) {
      if (!entry.endsWith('.ts')) continue;
      readFileSync(join('src', entry), 'utf8').split('\n').forEach((line, i) => {
        if (banned.test(line)) hits.push(`src/${entry}:${i + 1}`);
      });
    }
    expect(hits).toEqual([]);
  });
});

describe('temporal', () => {
  const commits = ['2026-04-10T12:00:00Z', '2026-03-31T21:30:00Z', '2026-03-10T12:00:00Z',
    '2026-02-28T21:30:00Z', '2026-02-10T12:00:00Z', '2026-01-31T21:30:00Z']
    .map((date, i) => ({ hash: `c${6 - i}`, date, message: '', author: '' }));

  it.each(['monthly', 'weekly'] as const)('%s sampling picks the same commits in every time zone', strategy => {
    const pick = (tz: string) => { process.env.TZ = tz; return sampleCommits(commits, 5, strategy).map(c => c.hash); };
    const utc = pick('UTC');
    expect(pick('Asia/Dubai')).toEqual(utc);
    expect(pick('America/Los_Angeles')).toEqual(utc);
    if (strategy === 'monthly') expect(utc).toEqual(['c6', 'c4', 'c2', 'c1']);
  });

  it('weekly sampling keeps the last days of December apart from the first days of January', () => {
    // 29 December 2025 is in the first ISO week of 2026, 1 January 2027 in the last one of 2026.
    const pick = (...dates: string[]) => sampleCommits([...dates, '2020-01-01', '2020-01-02'].map(date => ({ hash: date, date: `${date}T12:00:00Z`, message: '', author: '' })), dates.length + 1, 'weekly')
      .map(c => c.hash).filter(hash => hash > '2021');
    expect(pick('2025-12-30', '2025-06-10', '2025-01-02')).toEqual(['2025-12-30', '2025-06-10', '2025-01-02']);
    expect(pick('2027-01-01', '2026-12-30', '2026-06-10')).toEqual(['2026-12-30', '2026-06-10']);
  });

  it('reads commit messages that contain "|", also over a snapshot saved by 1.29.3', async () => {
    const repo = tempDir();
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Ann | Lee', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: repo });
    git('init', '-q');
    writeFileSync(join(repo, 'a.ts'), 'export const a = 1;\n');
    git('add', '-A');
    git('commit', '-qm', 'fix: a | b');
    const [commit] = await getCommitLog(repo);
    expect(commit).toMatchObject({ message: 'fix: a | b', author: 'Ann | Lee' });

    const out = join(repo, 'out');
    saveSnapshot({ commitHash: commit.hash, commitDate: commit.date, commitMessage: 'fix: a ', commitAuthor: ' b',
      stats: { totalFiles: 1, totalSymbols: 1, totalEdges: 0, languages: {} }, files: [], edges: [] }, out);
    expect(loadCommitSnapshot(commit, out)).toMatchObject({ commitMessage: 'fix: a | b', commitAuthor: 'Ann | Lee' });
  });
});

describe('answers from the graph', () => {
  it('breaks ties between equally connected files by path', async () => {
    const root = tempDir();
    for (const name of ['b', 'B', 'a', 'c']) writeFileSync(join(root, `${name}${name === 'B' ? '2' : '1'}.ts`), `export const ${name} = 1;\n`);
    const graph = buildGraph(await parseProject(root), root);
    expect(getArchitectureSummary(graph, root).mostConnectedFiles.map(f => f.filePath)).toEqual(['B2.ts', 'a1.ts', 'b1.ts', 'c1.ts']);
  });

  it('gives the same Markdown files when docs are generated again', async () => {
    const root = tempDir();
    writeFileSync(join(root, 'a.ts'), "import { b } from './b';\nexport function a() { return b(); }\n");
    writeFileSync(join(root, 'b.ts'), 'export function b() { return 1; }\nexport function unused() {}\n');
    const graph = buildGraph(await parseProject(root), root);
    const generate = async (parseTime: number) => {
      const outputDir = join(root, '.depwire');
      const result = await generateDocs(graph, root, '9.8.7', parseTime,
        { outputDir, format: 'markdown', include: ['all'], update: false, verbose: false, stats: false });
      expect(result.errors).toEqual([]);
      const files = Object.fromEntries(result.generated.map(name => [name, readFileSync(join(outputDir, name), 'utf8')]));
      return { files, metadata: JSON.parse(readFileSync(join(outputDir, 'metadata.json'), 'utf8')) };
    };
    const first = await generate(1.23);
    const second = await generate(4.56);
    expect(second.files).toEqual(first.files);
    expect(Object.keys(first.files)).toHaveLength(13);
    for (const [name, text] of Object.entries(first.files)) {
      expect(text, name).toContain('> Auto-generated by Depwire 9.8.7 | 2 files');
      expect(text, name).not.toContain(new Date().toISOString().slice(0, 10));
    }
    expect(second.metadata).toMatchObject({ version: '9.8.7', parse_time_seconds: 4.6 });
    expect(second.metadata.generated_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  });
});
