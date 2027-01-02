/** Links between a request and the server that answers it, in JavaScript and TypeScript. */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { detectRestApiEdges } from '../src/cross-language/detectors/rest-api.js';

const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

function links(files: Record<string, string>): string[] {
  const root = mkdtempSync(join(tmpdir(), 'api-links-'));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
  return [...new Set(detectRestApiEdges(Object.keys(files).map(filePath => ({ filePath, symbols: [], edges: [] })), root).map(edge => `${edge.sourceFile}:${edge.sourceLine} -> ${edge.targetFile}:${edge.targetLine}`))].sort();
}

const SERVER = "const app = express();\napp.get('/', home);\napp.post('/users', add);\napp.get('/users/:id', one);\n";

describe('a route definition is not a request', () => {
  it.each([
    ['a router made in the file', "const items = new Hono<{ Bindings: Env }>();\nitems.get('/', auth, async c => c.json(1));"],
    ['a name that ends with Routes', "import { itemRoutes } from './made';\nitemRoutes.get('/', auth, list);"],
    ['a server that a function is given', "export default async function add(server) {\n  server.get('/', async (request, reply) => 1);\n}"],
    ['a request in a comment', "// fetch('/')\n * api.get('/')"],
  ])('%s', (_name, source) => {
    expect(links({ 'server.ts': SERVER, 'items.ts': source })).toEqual([]);
  });

  it('keeps the requests', () => {
    expect(links({ 'server.ts': SERVER, 'web.ts': "fetch('/users', { method: 'POST' });\nclient.post('/users', body);" })).toEqual(['web.ts:1 -> server.ts:3', 'web.ts:1 -> server.ts:4', 'web.ts:2 -> server.ts:3', 'web.ts:2 -> server.ts:4'].sort());
  });
});

describe('a request to an address that is a variable', () => {
  it.each([
    ['a path and a method', "fetch(`${API}/users`, {\n  method: 'POST',\n});", ['web.ts:1 -> server.ts:3']],
    ['a part that is known later', 'fetch(`${env.API_URL}/users/${id}?full=1`)', ['web.ts:1 -> server.ts:4']],
    ['a client', 'await http.post(`${API}/users`, body)', ['web.ts:1 -> server.ts:3']],
    ['another method', 'fetch(`${API}/users`)', []],
    ['another path', 'fetch(`${API}/users/${id}/posts`)', []],
    ['the address of another company', "const API = 'https://api.example.com';\nfetch(`${API}/users/${id}`)", []],
    ['an address on this computer', "const API = 'http://localhost:3000';\nfetch(`${API}/users/${id}`)", ['web.ts:2 -> server.ts:4']],
  ])('%s', (_name, source, expected) => {
    expect(links({ 'server.ts': SERVER, 'web.ts': source })).toEqual(expected);
  });

  it('is not linked when two servers can answer it', () => {
    expect(links({ 'a.ts': SERVER, 'b.ts': SERVER, 'web.ts': 'fetch(`${API}/users/${id}`)' })).toEqual([]);
  });

  it.each([
    ['Hono', "import { users } from './routes/users.js';\nconst app = new Hono().basePath('/api');\napp.route('/users', users);", "export const users = new Hono();\nusers.get('/:id', c => 1);"],
    ['Express with a default export', "import users from './routes/users';\nconst app = express();\napp.use('/api/users', auth, users);", "const router = Router();\nrouter.get('/:id', one);\nexport default router;"],
    ['require', "const app = express();\n\napp.use('/api/users', require('./routes/users'));", "const router = express.Router();\nrouter.get('/:id', one);\nmodule.exports = router;"],
  ])('follows the path that a router is mounted on: %s', (_name, app, users) => {
    expect(links({ 'app.ts': app, 'routes/users.ts': users, 'web.ts': 'fetch(`${API}/api/users/${id}`);\nfetch(`${API}/${id}`);' })).toEqual(['web.ts:1 -> routes/users.ts:2']);
  });
});
