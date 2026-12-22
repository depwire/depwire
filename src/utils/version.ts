import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

/** The running Depwire version. Walks up, because the source, the npm bundle and the MCPB bundle differ in depth. */
export function packageVersion(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8'));
      if (pkg.name === 'depwire-cli') return pkg.version;
    } catch { /* not in this folder */ }
    dir = dirname(dir);
  }
  return '0.0.0';
}
