import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { npmAuditFindings, type NpmAudit } from '../src/security/npm-audit.js';
import { formatTable, formatJSON, formatSARIF } from '../src/security/reporter.js';
import type { SecurityScanResult } from '../src/security/types.js';

const audit: NpmAudit = JSON.parse(readFileSync(new URL('./fixtures/npm-audit/three-cases.json', import.meta.url), 'utf8'));
const packages = { 'node_modules/simple-git': { version: '3.35.2' } };
function result(): SecurityScanResult {
  const findings = npmAuditFindings(audit, packages);
  findings.forEach((f,i) => f.id = `SEC-${i+1}`);
  return { scannedAt: '', projectRoot: '/fixture', filesScanned: 1, findings, suppressed: [],
    summary: { total:3, high:2, medium:1, low:0, critical:0, info:0, suppressed:0 },
    dependencyAudit: { ran:true, packageManager:'npm', rawOutput:'' } };
}
describe('npm advisory presentation', () => {
  it.each(['table', 'json', 'sarif'])('distinguishes direct, aggregate and unfixable cases in %s', format => {
    const r = result();
    const output = format === 'table' ? formatTable(r, 0) : format === 'json' ? formatJSON(r) : formatSARIF(r, '1.20.0');
    expect(r.findings).toHaveLength(3);
    expect(output).toContain('Vulnerable dependency: simple-git');
    expect(output).toContain('Dependency vulnerable via transitives: depwire-cli');
    expect(output).toContain('depwire-cli → simple-git 3.35.2');
    expect(output).toContain('GHSA-hffm-xvc3-vprc');
    expect(output).toContain('https://github.com/advisories/GHSA-hffm-xvc3-vprc');
    expect(output).toContain('No automatic fix available in this dependency tree.');
    expect(output).toContain('npm proposes updating simple-git to 3.36.0.');
    expect(output).toContain('Check GHSA-hffm-xvc3-vprc for patched versions of simple-git (affected range: <3.36.0).');
    expect(output).toContain('Check GHSA-aaaa-bbbb-cccc for patched versions of unpatched-fixture');
    expect(output).not.toContain('depwire-cli@*');
    expect(output).not.toContain('No fix currently available');
    if (format === 'json') expect(JSON.parse(output).findings).toHaveLength(3);
    if (format === 'sarif') {
      const run = JSON.parse(output).runs[0];
      expect(run.results).toHaveLength(3);
      expect(run.tool.driver.rules[1].help.text).toContain('3.36.0');
    }
  });
  it('does not infer no upstream patch from fixAvailable false', () => {
    const findings = npmAuditFindings(audit);
    expect(findings[1].suggestedFix).toContain('Check GHSA-hffm-xvc3-vprc');
    expect(findings[2].suggestedFix).not.toContain('No upstream patch exists');
  });
  it('retains multiple-hop, mixed, missing and cyclic via references without dropping findings', () => {
    const input = structuredClone(audit);
    input.vulnerabilities!.wrapper = { severity:'high', range:'*', via:['depwire-cli', 'missing', 'wrapper'], fixAvailable:false };
    input.vulnerabilities!['simple-git'].via.push('unpatched-fixture');
    const findings = npmAuditFindings(input, packages);
    expect(findings).toHaveLength(4);
    expect(findings[3].description).toContain('wrapper → depwire-cli → simple-git 3.35.2');
    expect(findings[3].description).toContain('cyclic audit reference');
    expect(findings[3].description).toContain('advisory details unavailable');
    expect(findings[0].title).toBe('Vulnerable dependency: simple-git');
    expect(findings[0].suggestedFix).toContain('Check GHSA-aaaa-bbbb-cccc for patched versions of unpatched-fixture');
  });
});
