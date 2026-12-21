import { afterEach, expect, it, vi } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGraph } from '../src/graph/index.js';
import { parseProject } from '../src/parser/index.js';
import { scanSecurity } from '../src/security/scanner.js';

vi.mock('child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execSync: vi.fn(),
}));

const roots: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('returns the same result whether GitHub answers, rate-limits or is offline, and never calls it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'depwire-determinism-'));
  roots.push(root);
  writeFileSync(join(root, 'package.json'), '{"dependencies":{"simple-git":"^3.35.2"}}');
  writeFileSync(join(root, 'index.ts'), 'export const run = (input: string) => eval(input);\n');
  vi.mocked(execSync).mockReturnValue(
    readFileSync(new URL('./fixtures/npm-audit/three-cases.json', import.meta.url), 'utf8'));
  const graph = buildGraph(await parseProject(root), root);

  const patched = {
    ok: true,
    json: async () => ({ vulnerabilities: [{
      package: { ecosystem: 'npm', name: 'simple-git' }, first_patched_version: '3.36.0',
    }] }),
  };
  const responses = [
    vi.fn().mockResolvedValue(patched),
    vi.fn().mockResolvedValue({ ok: false, status: 403 }),
    vi.fn().mockRejectedValue(new Error('offline')),
  ];
  const results = [];
  for (const fetchMock of responses) {
    vi.stubGlobal('fetch', fetchMock);
    const { scannedAt: _scannedAt, ...result } = await scanSecurity(root, graph);
    results.push(result);
  }

  expect(results[0].findings.some(f => f.vulnerabilityClass === 'dependency-cve')).toBe(true);
  expect(results[1]).toEqual(results[0]);
  expect(results[2]).toEqual(results[0]);
  for (const fetchMock of responses) expect(fetchMock).not.toHaveBeenCalled();
});
