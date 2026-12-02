import { afterAll, beforeAll, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const entry = resolve(import.meta.dirname, '../dist/index.js');
const cwd = mkdtempSync(join(tmpdir(), 'depwire-bare-mcp-'));
const ttyStub = join(cwd, 'tty.cjs');
beforeAll(() => {
  // Like query-json.test.ts, consume the CLI built before tests by CI.
  // Never rebuild/clean shared dist while other test workers are using it.
  expect(existsSync(entry), 'run npm run build first').toBe(true);
  // Portable TTY boundary stub: only stdin.isTTY is overridden; the built CLI
  // and Commander execute normally. No platform skips or external pty dependency.
  writeFileSync(ttyStub, "Object.defineProperty(process.stdin, 'isTTY', { value: true });\n");
});
afterAll(() => rmSync(cwd, { recursive: true, force: true }));

async function listTools(args: string[]): Promise<string[]> {
  const child = spawn(process.execPath, [entry, ...args], { cwd, stdio: 'pipe' });
  let stderr = '';
  let buffer = '';
  let initialized = false;
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n');
  try {
    return await new Promise<string[]>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`MCP timed out: ${stderr}`)), 15_000);
      const fail = (error: Error) => { clearTimeout(timeout); reject(error); };
      child.on('error', fail);
      child.stdin.on('error', fail);
      child.on('exit', (code, signal) => fail(new Error(`MCP exited ${code}/${signal}: ${stderr}`)));
      child.stdout.setEncoding('utf8').on('data', chunk => {
        buffer += chunk;
        let newline: number;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          try {
            const message = JSON.parse(line);
            if (message.error) throw new Error(JSON.stringify(message.error));
            if (message.id === 1) {
              expect(message.result.protocolVersion).toBe('2024-11-05');
              initialized = true;
              send({ jsonrpc: '2.0', method: 'notifications/initialized' });
              send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
            } else if (message.id === 2) {
              expect(initialized).toBe(true);
              const names = message.result.tools.map((tool: { name: string }) => tool.name).sort();
              clearTimeout(timeout);
              resolve(names);
            }
          } catch (error) { fail(error as Error); }
        }
      });
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'bare-cli-test', version: '1.0.0' },
      } });
    });
  } finally {
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    child.kill();
    await closed;
  }
}

it('bare piped invocation initializes and exposes the same 24 tools as explicit mcp', async () => {
  const explicit = await listTools(['mcp']);
  const bare = await listTools([]);
  expect(explicit).toHaveLength(24);
  expect(new Set(explicit).size).toBe(24);
  expect(bare).toEqual(explicit);
  console.log('MCP tool names:', JSON.stringify(bare));
}, 40_000);

it('TTY bare invocation retains usage on stderr and exit 1 on every platform', () => {
  const run = (args: string[]) => spawnSync(process.execPath, ['--require', ttyStub, entry, ...args], {
    cwd, encoding: 'utf8', timeout: 10_000,
  });
  const help = run(['--help']);
  const bare = run([]);
  expect(help.error).toBeUndefined();
  expect(help.status).toBe(0);
  expect(help.stdout).toContain('Usage: depwire [options] [command]');
  expect(bare.error).toBeUndefined();
  expect(bare.status).toBe(1);
  expect(bare.stdout).toBe('');
  expect(bare.stderr.replace(/\r\n/g, '\n').endsWith(help.stdout.replace(/\r\n/g, '\n'))).toBe(true);
});
