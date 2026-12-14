import { spawnSync } from 'child_process';
import { resolve } from 'path';

const repo = resolve(__dirname, '..');

function runPython(source: string): void {
  const result = spawnSync(process.env.ORION_RELEASE_PYTHON ?? 'python3', ['-c', source], {
    cwd: repo,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    encoding: 'utf8',
    timeout: 10_000,
  });
  expect({
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
  }).toEqual(expect.objectContaining({ status: 0, signal: null }));
}

const loadSmoke = String.raw`
import importlib.util
import os
from pathlib import Path
import sys
from unittest.mock import patch

repo = Path.cwd().resolve()
sys.path.insert(0, str(repo / 'scripts' / 'smoke'))
spec = importlib.util.spec_from_file_location('terminal_smoke', repo / 'scripts' / 'smoke' / 'terminal-ui-pty-smoke.py')
smoke = importlib.util.module_from_spec(spec)
spec.loader.exec_module(smoke)
`;

test('counts a full repaint only after receiving the complete synchronized frame', () => {
  runPython(String.raw`
import sys
sys.path.insert(0, 'scripts/smoke')
from pty_terminal_screen import SYNC_FRAME_END, SYNC_FRAME_START, TerminalModel

screen = TerminalModel(rows=6, cols=42)
screen.feed(b'Running tools')
screen.resize(rows=6, cols=24)
assert screen.full_repaint_count == 0

screen.feed((SYNC_FRAME_START + '\x1b[H\x1b[2J' + 'Running tools · Esc').encode())
assert screen.full_repaint_count == 0
assert screen.lines()[0].strip() == 'Running tools'
screen.feed(SYNC_FRAME_END.encode())
assert screen.full_repaint_count == 1
assert screen.lines()[0].strip() == 'Running tools · Esc'

screen.feed((SYNC_FRAME_START + '\x1b[2;1H' + '› ' + SYNC_FRAME_END).encode())
assert screen.full_repaint_count == 1
assert screen.lines()[1].startswith('› ')
`);
});

describe('technical terminal smoke fixture isolation', () => {
  test('models split UTF-8 and ANSI chunks as the same visible terminal frame', () => {
    runPython(`${loadSmoke}
payload = '\\r\\x1b[2K[session] › 输入中事地方'.encode('utf-8')
whole = smoke.TerminalModel(rows=24, cols=100)
whole.feed(payload)
split = smoke.TerminalModel(rows=24, cols=100)
for byte in payload:
    split.feed(bytes([byte]))
assert split.lines() == whole.lines(), (split.lines(), whole.lines())
assert '输入中事地方' in ''.join(split.lines()).replace(' ', '')
`);
  });

  test('uses fresh workspaces without changing checkout AGENTS or tool fixtures', () => {
    runPython(`${loadSmoke}
agents_before = (repo / 'AGENTS.md').read_bytes()
fixture_names = [smoke.DEFAULT_WRITE_TARGET, smoke.BLOCKED_WRITE_TARGET, smoke.CONTEXT_FIXTURE]
fixtures_before = {name: (repo / name).read_bytes() if (repo / name).exists() else None for name in fixture_names}
workspaces = []

def inspect_run(runner_repo, workspace, config_dir):
    assert runner_repo == repo
    assert workspace != repo and repo not in workspace.parents
    assert (workspace / 'AGENTS.md').read_text().strip() == smoke.CONTEXT_RULE_MARKER
    assert (workspace / smoke.CONTEXT_FIXTURE).read_text().strip() == smoke.CONTEXT_FILE_MARKER
    assert all((workspace / 'src' / f'{name}.ts').is_file() for name in ('a', 'b', 'c'))
    assert Path(config_dir).parent == workspace.parent
    (workspace / smoke.DEFAULT_WRITE_TARGET).write_text('default write')
    assert not (workspace.parent / smoke.BLOCKED_WRITE_TARGET).exists()
    workspaces.append(workspace)
    return 0

with patch.object(smoke, 'run_smoke', side_effect=inspect_run):
    assert smoke.main() == 0
    assert smoke.main() == 0

assert workspaces[0] != workspaces[1]
assert all(not workspace.exists() for workspace in workspaces)
assert (repo / 'AGENTS.md').read_bytes() == agents_before
for name, before in fixtures_before.items():
    file = repo / name
    assert (file.read_bytes() if file.exists() else None) == before
`);
  });

  test('runs either attested source or installed command from the isolated workspace', () => {
    runPython(`${loadSmoke}
import tempfile

with tempfile.TemporaryDirectory(prefix='orion-terminal-spawn-test-') as scratch:
    workspace = smoke.prepare_workspace(Path(scratch))
    for runner in ([str(repo / 'node_modules' / '.bin' / 'ts-node'), str(repo / 'src' / 'cli.ts')], ['/installed/bin/orion']):
        with patch.object(smoke, 'resolve_orion_command', return_value=runner) as identity:
            with patch.object(smoke.subprocess, 'Popen') as spawn:
                process, master = smoke.spawn_orion(repo, workspace, str(Path(scratch) / 'config'))
                os.close(master)
                identity.assert_called_once_with(repo, [str(repo / 'node_modules' / '.bin' / 'ts-node'), str(repo / 'src' / 'cli.ts')])
                args, kwargs = spawn.call_args
                assert args[0] == [*runner, '--ui', 'terminal']
                assert kwargs['cwd'] == workspace
                assert kwargs['env']['ORION_CODE_CONFIG_DIR'] == str(Path(scratch) / 'config')
                assert kwargs['env']['TS_NODE_PROJECT'] == str(repo / 'tsconfig.json')
`);
  });
});
