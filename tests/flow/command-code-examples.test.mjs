import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FAKE_FILES } from '../helpers/paths.mjs';
import { makeTempGitRepo, rmFlowDir, runFlowCospan } from '../helpers/flow.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const fakeCmd = path.join(root, 'tests', 'fakes', 'fake-cmd.mjs');

for (const [file, expected] of [
  ['command-code-review.mjs', /# Command Code[\s\S]*# Codex/],
  ['command-code-orchestrate.mjs', /Orchestrator dynamically spawned 3 workers/],
]) {
  test(`Command Code Flow example ${file} runs with offline harnesses`, () => {
    const repo = makeTempGitRepo();
    try {
      const result = runFlowCospan(
        ['flow', path.join(root, 'examples', file), '--foreground', '--prompt', 'Review changes'],
        { cwd: repo, env: { CMD_BIN: fakeCmd } }
      );
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, expected);
    } finally {
      rmFlowDir(repo);
      rmFlowDir(`${repo}-cospan-cfg`);
    }
  });
}

test('Command Code implementation Flow resumes the exact author session after Codex review', () => {
  const repo = makeTempGitRepo();
  try {
    const opts = {
      cwd: repo,
      env: { CLAUDE_BIN: FAKE_FILES.claude, CMD_BIN: fakeCmd, FAKE_FLOW_CMD_REVIEW: '1' },
    };
    const result = runFlowCospan(
      [
        'flow',
        path.join(root, 'examples', 'command-code-implementation.mjs'),
        '--foreground',
        '--unrestricted',
        '--prompt',
        'Apply a fixture change',
      ],
      opts
    );
    assert.equal(result.code, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /model=gemini-4-hydrogen/);
    const status = runFlowCospan(['status'], opts).stdout;
    const ids = [...status.matchAll(/^(cmd-[^ ]+) /gm)].map((match) => match[1]);
    assert.equal(ids.length, 2, status);
    const records = ids.map((id) => JSON.parse(runFlowCospan(['status', id], opts).stdout));
    assert.equal(records[1].continued_from, records[0].id);
    assert.equal(records[1].conversation_id, records[0].conversation_id);
  } finally {
    rmFlowDir(repo);
    rmFlowDir(`${repo}-cospan-cfg`);
  }
});
