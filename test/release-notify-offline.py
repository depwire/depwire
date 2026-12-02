#!/usr/bin/env python3
"""Run exact workflow shell blocks offline; gh is replaced with a local recorder."""
import json, os, re, subprocess, tempfile
from pathlib import Path
workflow = (Path(__file__).resolve().parents[1] / '.github/workflows/release-notify.yml').read_text()
blocks = re.findall(r'^        run: \|\n((?:          .*\n|\n)+)', workflow, re.M)
assert len(blocks) == 4, len(blocks)
blocks = ['\n'.join(line[10:] for line in block.splitlines()) for block in blocks]
assert 'continue-on-error' not in workflow
assert workflow.count('needs: validate-release') == 1
for job in ('notify-action', 'notify-vscode'):
 section = workflow.split('  '+job+':\n', 1)[1].split('    runs-on:', 1)[0]
 assert 'needs: [validate-release, wait-for-npm]' in section
wait = blocks.pop(1)
assert 'interval=30' in wait and 'limit=600' in wait
assert 'VERSION: ${{ needs.validate-release.outputs.version }}' in workflow.split('  wait-for-npm:', 1)[1].split('  notify-action:', 1)[0]
assert '${{' not in wait
wait = wait.replace('interval=30', 'interval=1').replace('limit=600', 'limit=2')
# Advance a fake clock through stubbed sleep, avoiding wall-clock/load races.
wait = wait.replace('$SECONDS', '$(cat "$MOCK_CLOCK")').replace('SECONDS - started', '$(cat "$MOCK_CLOCK") - started')
sample = {'action':'published','release':{'tag_name':'v1.29.1'}}

with tempfile.TemporaryDirectory(prefix='c1-offline-') as tmp:
 root=Path(tmp)
 (root/'gh').write_text('''#!/usr/bin/env python3
import json, os, sys
assert sys.argv[1:4] == ['api', '--method', 'POST']
assert sys.argv[5:] == ['--input', '-']
print('POST https://api.github.com/' + sys.argv[4])
print(json.dumps(json.load(sys.stdin), separators=(',', ':')))
if os.environ.get('MOCK_HTTP_FAILURE') == '1':
 print('gh: simulated HTTP 403', file=sys.stderr)
 sys.exit(1)
''')
 (root/'gh').chmod(0o755)
 env={**os.environ,'PATH':str(root)+os.pathsep+os.environ['PATH'],'GITHUB_OUTPUT':str(root/'output'),'GH_TOKEN':'offline-placeholder','VERSION':'1.29.1','EVENT_NAME':'release','INPUT_VERSION':''}
 def run(label,block,expected,**extra):
  result=subprocess.run(['/bin/bash','--noprofile','--norc','-e','-o','pipefail','-c',block],cwd=root,env={**env,**extra},text=True,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=15)
  print(f'CASE {label}: exit={result.returncode}')
  print(result.stdout.strip())
  assert (result.returncode == 0) == expected, label
  return result.stdout
 (root/'package.json').write_text('{"version":"1.29.1"}')
 event=sample
 assert event['action']=='published'
 run('release.published valid tag/package',blocks[0],True,RELEASE_TAG=event['release']['tag_name'])
 assert (root/'output').read_text()=='version=1.29.1\n'
 for name,block in zip(['action','vscode'],blocks[1:]):
  out=run(name+' exact request',block,True)
  assert json.loads(out.splitlines()[1])=={'event_type':'cli-published','client_payload':{'version':'1.29.1'}}
 (root/'package.json').write_text('{"version":"1.29.0"}')
 run('v1.29.1 versus package 1.29.0 mismatch',blocks[0],False,RELEASE_TAG='v1.29.1')
 run('non-semver tag',blocks[0],False,RELEASE_TAG='latest')
 for name,block in zip(['action','vscode'],blocks[1:]):
  out=run(name+' empty secret',block,False,GH_TOKEN='')
  assert 'Missing or empty secret DOWNSTREAM_DISPATCH_TOKEN_' in out
  assert 'POST https://' not in out
  run(name+' HTTP failure',block,False,MOCK_HTTP_FAILURE='1')
 run('vscode still runnable after action failure',blocks[2],True)
 (root/'output').write_text('')
 run('manual prerelease with mismatched package',blocks[0],True,EVENT_NAME='workflow_dispatch',INPUT_VERSION='1.29.1-rc.1',RELEASE_TAG='')
 assert (root/'output').read_text()=='version=1.29.1-rc.1\n'
 for name,block in zip(['action','vscode'],blocks[1:]):
  out=run('manual '+name+' exact request',block,True,VERSION='1.29.1-rc.1')
  assert json.loads(out.splitlines()[1])=={'event_type':'cli-published','client_payload':{'version':'1.29.1-rc.1'}}
 run('manual invalid version',blocks[0],False,EVENT_NAME='workflow_dispatch',INPUT_VERSION='not-semver',RELEASE_TAG='v1.29.0')
 (root/'npm').write_text("""#!/usr/bin/env python3
import os, sys
from pathlib import Path
assert sys.argv[1:] == ['view', 'depwire-cli@1.29.1', 'version', '--fetch-retries=0']
p=Path('poll-count')
n=int(p.read_text())+1 if p.exists() else 1
p.write_text(str(n))
mode=os.environ['MOCK_NPM']
if mode == 'present' or (mode in ('later', 'hard-error-then-success') and n >= 2):
 print('1.29.1')
elif mode == 'different':
 print('1.29.0')
elif mode == 'empty' or (mode == 'error-then-empty' and n >= 2):
 pass
else:
 print('npm error code '+('E404' if mode == 'missing' else 'EACCES'), file=sys.stderr)
 sys.exit(1)
""")
 (root/'npm').chmod(0o755)
 (root/'sleep').write_text('''#!/usr/bin/env python3
import os, sys
from pathlib import Path
p=Path(os.environ['MOCK_CLOCK'])
p.write_text(str(int(p.read_text())+int(sys.argv[1])))
''')
 (root/'sleep').chmod(0o755)
 for mode,success,count in [('present',True,1),('later',True,2),('missing',False,2),('different',False,2),('empty',False,2),('error',False,2),('hard-error-then-success',True,2),('error-then-empty',False,2)]:
  (root/'poll-count').unlink(missing_ok=True)
  (root/'clock').write_text('0')
  out=run('npm '+mode,wait,success,MOCK_NPM=mode,MOCK_CLOCK=str(root/'clock'))
  assert int((root/'poll-count').read_text()) == count
  if success:
   assert out.rstrip().endswith('1.29.1')
  else:
   assert '::error::Timed out waiting for depwire-cli@1.29.1 after 2s' in out
  if mode in ('hard-error-then-success', 'error-then-empty'):
   assert 'npm: npm error code EACCES' in out
  if mode == 'error':
   assert 'npm error code EACCES' in out
 # Inject a printer failure under the same bash -e shell used by every case.
 (root/'sed').write_text('#!/bin/sh\nexit 74\n')
 (root/'sed').chmod(0o755)
 (root/'poll-count').unlink(missing_ok=True)
 (root/'clock').write_text('0')
 out=run('npm printer failure then success',wait,True,MOCK_NPM='later',MOCK_CLOCK=str(root/'clock'))
 assert int((root/'poll-count').read_text()) == 2
 assert '::warning::could not print npm stderr' in out
 assert out.rstrip().endswith('1.29.1')
print('PASS: 14 preserved offline cases + 9 npm wait cases; dependency graph and 30s/600s constants verified; no network requests made.')
