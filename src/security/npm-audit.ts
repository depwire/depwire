import type { SecurityFinding, Severity } from './types.js';

interface Advisory {
  source: number;
  name: string;
  dependency?: string;
  title: string;
  url?: string;
  range: string;
}
interface Vulnerability {
  severity: string;
  range: string;
  via: (string | Advisory)[];
  nodes?: string[];
  fixAvailable: boolean | { name: string; version: string; isSemVerMajor: boolean };
}
export interface NpmAudit {
  vulnerabilities?: Record<string, Vulnerability>;
}

/**
 * Keep one finding per npm package entry, including aggregate entries.
 *
 * A pure function of the audit report and the lockfile, so the same input always
 * gives the same text. Do not add network lookups here: advisory APIs rate-limit
 * anonymous callers, which made suggestedFix change between identical scans.
 */
export function npmAuditFindings(
  audit: NpmAudit,
  packages: Record<string, { version?: string }> = {},
): SecurityFinding[] {
  const vulnerabilities = audit.vulnerabilities || {};
  const label = (name: string) => {
    const versions = [...new Set((vulnerabilities[name]?.nodes || [])
      .map(n => packages[n]?.version).filter(Boolean))];
    return versions.length ? `${name} ${versions.join(', ')}` : name;
  };
  return Object.entries(vulnerabilities).map(([name, vuln]) => {
    const details: string[] = [];
    const fixes = new Set<string>();
    const visit = (current: string, path: string[]) => {
      const entry = vulnerabilities[current];
      if (!entry) { details.push(`${path.map(label).join(' → ')} (advisory details unavailable).`); return; }
      for (const via of entry.via) {
        if (typeof via === 'string') {
          if (path.includes(via)) {
            details.push(`${[...path, via].map(label).join(' → ')} (cyclic audit reference).`);
          } else visit(via, [...path, via]);
          continue;
        }
        const id = via.url?.match(/GHSA-[\w-]+/)?.[0] || `npm advisory ${via.source}`;
        details.push(`${path.map(label).join(' → ')}: ${via.title}. Affected range (${via.name}): ${via.range}. ${id}${via.url ? ` — ${via.url}` : ''}.`);
        fixes.add(`Check ${id} for patched versions of ${via.name} (affected range: ${via.range}).`);
      }
    };
    visit(name, [name]);
    const automatic = vuln.fixAvailable === false
      ? 'No automatic fix available in this dependency tree.'
      : typeof vuln.fixAvailable === 'object'
        ? `npm proposes updating ${vuln.fixAvailable.name} to ${vuln.fixAvailable.version}${vuln.fixAvailable.isSemVerMajor ? ' (breaking version change)' : ''}.`
        : 'npm reports an automatic fix available in this dependency tree.';
    const transitiveOnly = vuln.via.length > 0 && vuln.via.every(v => typeof v === 'string');
    const severity: Severity = vuln.severity === 'critical' ? 'critical'
      : vuln.severity === 'high' ? 'high' : vuln.severity === 'moderate' ? 'medium' : 'low';
    return {
      id: '', severity, vulnerabilityClass: 'dependency-cve', file: 'package.json',
      title: transitiveOnly ? `Dependency vulnerable via transitives: ${name}` : `Vulnerable dependency: ${name}`,
      description: `${transitiveOnly ? `${name} is flagged only because of vulnerable dependencies. ` : ''}${details.join(' ')}`,
      attackScenario: `An attacker could exploit the reported dependency vulnerabilities affecting ${name}.`,
      suggestedFix: [automatic, ...fixes].join(' '),
    };
  });
}
