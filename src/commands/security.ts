import { resolve } from 'path';
import { buildGraph } from '../graph/index.js';
import { countGraphSymbols } from '../graph/counts.js';
import { parseProject } from '../parser/index.js';
import { findProjectRoot } from '../utils/files.js';
import { packageVersion } from '../utils/version.js';
import { scanSecurity } from '../security/scanner.js';
import { formatTable, formatJSON, formatSARIF } from '../security/reporter.js';
import type { Severity, VulnerabilityClass } from '../security/types.js';

export interface SecurityCommandOptions {
  target?: string;
  class?: string[];
  dependencyAudit?: boolean;
  format?: string;
  failOn?: string;
}

const SEVERITY_ORDER: Severity[] = ['critical', 'high', 'medium', 'low', 'info'];

export async function securityCommand(
  dir: string,
  options: SecurityCommandOptions
): Promise<void> {
  const projectRoot = dir === '.' ? findProjectRoot() : resolve(dir);
  console.error(`Scanning: ${projectRoot}`);

  const startTime = Date.now();

  const parsedFiles = await parseProject(projectRoot);
  console.error(`Parsed ${parsedFiles.length} files`);

  const graph = buildGraph(parsedFiles, projectRoot);
  console.error(`Built graph: ${countGraphSymbols(graph)} symbols, ${graph.size} edges`);

  if (graph.order === 0) {
    console.error(`No parseable files found in ${projectRoot}. Nothing was analyzed, so no security scan was performed.`);
    if ((options.format || 'table') === 'json') {
      console.log(JSON.stringify({ status: 'no_parseable_files', findings: [] }, null, 2));
    }
    process.exit(2);
  }

  const result = await scanSecurity(projectRoot, graph, {
    target: options.target,
    classes: options.class as VulnerabilityClass[] | undefined,
    dependencyAudit: options.dependencyAudit,
    format: (options.format as 'table' | 'json' | 'sarif') || 'table',
    graphAware: true,
  });

  const elapsedMs = Date.now() - startTime;

  // Format and output
  const format = options.format || 'table';

  if (format === 'json') {
    console.log(formatJSON(result));
  } else if (format === 'sarif') {
    console.log(formatSARIF(result, packageVersion()));
  } else {
    console.log(formatTable(result, elapsedMs));
  }

  // Cloud upsell (stderr, skip for machine-readable output)
  if (format === 'table') {
    console.error(
      '\n\x1b[2m→ Full report at app.depwire.dev — free to sign up\x1b[0m'
    );
  }

  // Fail on severity threshold
  if (options.failOn) {
    const threshold = options.failOn as Severity;
    const thresholdIdx = SEVERITY_ORDER.indexOf(threshold);
    if (thresholdIdx >= 0) {
      const hasFindings = result.findings.some(
        f => SEVERITY_ORDER.indexOf(f.severity) <= thresholdIdx
      );
      if (hasFindings) {
        console.error(`Findings at or above ${threshold} severity detected — exiting with code 1`);
        process.exitCode = 1; // not exit(): it drops output a slow reader has not taken yet
      }
    }
  }
}
