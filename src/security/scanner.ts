import { canonicalPath } from '../graph/paths.js';
import type { DirectedGraph } from 'graphology';
import { existsSync } from 'fs';
import { join } from 'path';
import { parseProject } from '../parser/index.js';
import type { SecurityFinding, SecurityScanResult, SecurityScanOptions, Severity, VulnerabilityClass } from './types.js';
import { checkDependencies } from './checks/dependencies.js';
import { checkInjection } from './checks/injection.js';
import { checkSecrets } from './checks/secrets.js';
import { checkPathTraversal } from './checks/path-traversal.js';
import { checkAuth } from './checks/auth.js';
import { checkInputValidation } from './checks/input-validation.js';
import { checkInformationDisclosure } from './checks/information-disclosure.js';
import { checkCryptography } from './checks/cryptography.js';
import { checkFrontend } from './checks/frontend.js';
import { checkArchitecture } from './checks/architecture.js';
import { elevateByReachability } from './graph-aware.js';
import { suppressAllowlistedNativeBindings } from './native-bindings.js';
import { compareCanonical } from '../graph/order.js';

const SEVERITY_ORDER: Severity[] = ['critical', 'high', 'medium', 'low', 'info'];

export async function scanSecurity(
  projectRoot: string,
  graph: DirectedGraph,
  options: SecurityScanOptions = {}
): Promise<SecurityScanResult> {
  options = { ...options, target: options.target === undefined ? undefined : canonicalPath(options.target, projectRoot) };
  const startTime = Date.now();

  // Parse project to get files with content access
  const parsedFiles = await parseProject(projectRoot);

  // A failed parse cannot establish that a project has no security findings.
  if (parsedFiles.errorFiles.length > 0) {
    throw new Error(`Security scan incomplete: ${parsedFiles.errorFiles.length} files failed to parse.`);
  }

  // Filter to target if specified
  const filteredFiles = options.target
    ? parsedFiles.filter(f => f.filePath === options.target || f.filePath.endsWith('/' + options.target!))
    : parsedFiles;

  if (filteredFiles.length === 0) {
    throw new Error(options.target
      ? `No parseable files found for security scan target: ${options.target}`
      : 'No parseable files found for security scan.');
  }

  // Check if frontend files exist
  const hasFrontendFiles = filteredFiles.some(f => /\.(?:tsx|jsx|html)$/.test(f.filePath));

  // Run all checks in parallel
  const checkDependencyClasses = !options.classes?.length
    || options.classes.includes('dependency-cve')
    || options.classes.includes('supply-chain');
  const dependencySkipReason = options.target ? 'targeted-scan'
    : options.dependencyAudit === false ? 'disabled'
      : !checkDependencyClasses ? 'class-filter' : undefined;
  const checkResults = await Promise.all([
    // Skip dependency checks for single-file scans — they are repo-wide by nature
    dependencySkipReason
      ? Promise.resolve([]) : checkDependencies(filteredFiles, projectRoot),
    checkInjection(filteredFiles, projectRoot),
    checkSecrets(filteredFiles, projectRoot),
    checkPathTraversal(filteredFiles, projectRoot),
    checkAuth(filteredFiles, projectRoot),
    checkInputValidation(filteredFiles, projectRoot),
    checkInformationDisclosure(filteredFiles, projectRoot),
    checkCryptography(filteredFiles, projectRoot),
    hasFrontendFiles ? checkFrontend(filteredFiles, projectRoot) : Promise.resolve([]),
    checkArchitecture(filteredFiles, projectRoot, graph),
  ]);

  let findings = checkResults.flat();

  // Filter by vulnerability classes if specified
  if (options.classes && options.classes.length > 0) {
    const allowedClasses = new Set<VulnerabilityClass>(options.classes);
    findings = findings.filter(f => allowedClasses.has(f.vulnerabilityClass));
  }

  const suppression = suppressAllowlistedNativeBindings(findings);
  findings = suppression.findings;
  const suppressed = suppression.suppressed.sort(compareFindings);

  // Apply graph-aware severity elevation
  if (options.graphAware !== false) {
    findings = findings.map(f => elevateByReachability(f, graph, projectRoot));
  }

  // Critical first, then by place, because the ids below follow this order
  findings.sort((a, b) =>
    SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity) || compareFindings(a, b));

  // Assign sequential IDs
  findings.forEach((f, i) => {
    f.id = `SEC-${String(i + 1).padStart(3, '0')}`;
  });
  suppressed.forEach((f, i) => {
    f.id = `SUP-${String(i + 1).padStart(3, '0')}`;
  });

  // Build summary
  const summary = {
    critical: findings.filter(f => f.severity === 'critical').length,
    high: findings.filter(f => f.severity === 'high').length,
    medium: findings.filter(f => f.severity === 'medium').length,
    low: findings.filter(f => f.severity === 'low').length,
    info: findings.filter(f => f.severity === 'info').length,
    suppressed: suppressed.length,
    total: findings.length,
  };

  // Dependency audit info
  const depFindings = checkResults[0];
  const hasDeps = depFindings.length > 0;

  return {
    scannedAt: new Date().toISOString(),
    projectRoot,
    filesScanned: filteredFiles.length,
    findings,
    suppressed,
    summary,
    dependencyAudit: {
      ran: hasDeps,
      packageManager: hasDeps ? detectPackageManager(projectRoot) : null,
      rawOutput: '',
      skippedReason: dependencySkipReason,
    },
  };
}

type Sortable = Pick<SecurityFinding, 'file' | 'line' | 'vulnerabilityClass' | 'title' | 'symbol' | 'description'>;

function compareFindings(a: Sortable, b: Sortable): number {
  return compareCanonical(a.file, b.file)
    || (a.line ?? 0) - (b.line ?? 0)
    || compareCanonical(a.vulnerabilityClass, b.vulnerabilityClass)
    || compareCanonical(a.title, b.title)
    || compareCanonical(a.symbol ?? '', b.symbol ?? '')
    || compareCanonical(a.description, b.description);
}

function detectPackageManager(projectRoot: string): string {
  if (existsSync(join(projectRoot, 'package.json'))) return 'npm';
  if (existsSync(join(projectRoot, 'requirements.txt'))) return 'pip';
  if (existsSync(join(projectRoot, 'pyproject.toml'))) return 'pip';
  if (existsSync(join(projectRoot, 'Cargo.toml'))) return 'cargo';
  if (existsSync(join(projectRoot, 'go.mod'))) return 'go';
  if (existsSync(join(projectRoot, 'pom.xml'))) return 'maven';
  if (existsSync(join(projectRoot, 'build.gradle')) || existsSync(join(projectRoot, 'build.gradle.kts'))) return 'gradle';
  return 'unknown';
}
