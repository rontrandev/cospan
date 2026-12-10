import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { processIdentity } from '../../src/runtime/jobs/process-tree.mjs';
import { callTool } from '../../src/mcp/tools.mjs';
import { makeTempGitRepo, rmFlowDir, runFlowCospan } from '../helpers/flow.mjs';
import { COSPAN_BIN, FAKE_FILES, TESTS_DIR } from '../helpers/paths.mjs';

const fakeCmd = path.join(TESTS_DIR, 'fakes', 'fake-cmd.mjs');

function withFixture(fn) {
  return async () => {
    const cwd = makeTempGitRepo('cospan-command-code-');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-command-home-'));
    const env = {
      CMD_BIN: fakeCmd,
      HOME: home,
      USERPROFILE: home,
      COSPAN_HOME: path.join(home, '.cospan'),
      COSPAN_NO_UPDATE_CHECK: '1',
      COSPAN_WORKER_LINEAGE: '',
      FAKE_COSPAN_BIN: COSPAN_BIN,
    };
    const run = (args, options = {}) =>
      runFlowCospan(args, { cwd: options.cwd || cwd, env: { ...env, ...options.env } });
    const send = (prompt, flags = [], options) => {
      const result = run(
        ['send', '--to', 'cmd', '--raw', '--json', ...flags, '--prompt', prompt],
        options
      );
      assert.equal(result.code, 0, result.stderr);
      return JSON.parse(result.stdout).job_id;
    };
    const jobStatus = (id) => JSON.parse(run(['status', id]).stdout);
    try {
      await fn({ cwd, home, env, run, send, jobStatus });
    } finally {
      rmFlowDir(cwd);
      rmFlowDir(home);
    }
  };
}

test(
  'Command Code lifecycle preserves stdin, work directory, usage, native ID and trajectory',
  withFixture(({ cwd, home, run, jobStatus }) => {
    const folder = path.join(cwd, 'nested');
    const promptFile = path.join(home, 'prompt.txt');
    const argvFile = path.join(home, 'args.json');
    fs.mkdirSync(folder);
    const prompt = 'Đọc --yolo như văn bản.\n'.repeat(16_000);
    fs.writeFileSync(promptFile, prompt);
    const sent = run(
      [
        'send',
        '--to',
        'cmd',
        '--readonly',
        '--raw',
        '--json',
        '--prompt-file',
        promptFile,
        '--model',
        'provider/custom',
        '--effort',
        'high',
      ],
      {
        cwd: folder,
        env: { FAKE_CMD_ARGS_PATH: argvFile },
      }
    );
    assert.equal(sent.code, 0, sent.stderr);
    const { job_id: id } = JSON.parse(sent.stdout);
    assert.equal(run(['wait', id, '--timeout', '10s']).code, 0);
    const invocation = JSON.parse(fs.readFileSync(argvFile, 'utf8'));
    assert.equal(fs.realpathSync(invocation.cwd), fs.realpathSync(folder));
    assert.equal(invocation.prompt, prompt);
    assert.ok(invocation.args.includes('provider/custom'));
    assert.ok(invocation.args.includes('high'));
    assert.ok(invocation.args.includes('plan'));
    assert.ok(!invocation.args.includes('--yolo'));
    const job = jobStatus(id);
    assert.ok(job.conversation_id);
    assert.equal(job.usage.inputTokens, 12);
    assert.match(fs.readFileSync(job.events_file, 'utf8'), /unhandled_event/);
    assert.match(run(['result', id]).stdout, /^Command Code response/m);
    assert.ok(Buffer.byteLength(run(['observe', id]).stdout) <= 8192);
    const follow = run(['continue', '--id', id, '--json', '--prompt', 'Follow up']);
    assert.equal(follow.code, 0, follow.stderr);
    const continued = JSON.parse(follow.stdout);
    assert.equal(continued.conversation_id, job.conversation_id);
    assert.equal(run(['wait', continued.job_id, '--timeout', '10s']).code, 0);
    assert.match(run(['models', '--to', 'cmd']).stdout, /deepseek\/deepseek/);
    const answer = run(['ask', '--to', 'cmd', '--prompt', 'Short question']);
    assert.equal(answer.code, 0, answer.stderr);
    assert.equal(answer.stdout.trim(), 'Command Code response');
  })
);

test(
  'Command Code wait expiry preserves workers, batch works and cancellation settles',
  withFixture(async ({ run, send, jobStatus }) => {
    const first = send('fixture:delay', ['--readonly']);
    const second = send('fixture:delay', ['--readonly']);
    assert.equal(run(['wait', first, '--timeout', '1ms']).code, 2);
    const canceled = run(['cancel', second]);
    assert.equal(canceled.code, 0, canceled.stderr);
    assert.equal(run(['wait', second, '--timeout', '10s']).code, 4);
    assert.equal(run(['wait', first, '--timeout', '10s']).code, 0);
    const both = run(['wait', first, second, '--timeout', '10s']);
    assert.equal(both.code, 4);
    const timed = send('fixture:delay', ['--readonly', '--timeout', '900ms']);
    for (let i = 0; i < 60 && !jobStatus(timed).conversation_id; i++) {
      await delay(25);
    }
    assert.equal(run(['wait', timed, '--timeout', '10s']).code, 5);
  })
);

test(
  'Command Code writable opt-in does not come from a committed workspace config',
  withFixture(async ({ cwd, env, run }) => {
    fs.writeFileSync(
      path.join(cwd, 'cospan.config.json'),
      JSON.stringify({
        permissions: 'unrestricted',
        defaults: { cmd: { permissions: 'unrestricted' } },
      })
    );
    const denied = run(['send', '--to', 'cmd', '--prompt', 'write']);
    assert.equal(denied.code, 1);
    assert.match(denied.stderr, /require --unrestricted/);
    const args = { cwd, to: 'cmd', readonly: true, prompt: 'review', timeout: '10s' };
    const sent = await callTool(COSPAN_BIN, 'cospan_send', args, { env });
    assert.equal(sent.isError, false, sent.content[0].text);
    const { job_id: id } = JSON.parse(sent.content[0].text);
    const result = await callTool(COSPAN_BIN, 'cospan_wait', { cwd, id, timeout: '10s' }, { env });
    assert.equal(result.isError, false, result.content[0].text);
    assert.match(result.content[0].text, /Command Code response/);
  })
);

test(
  'Opted-in Command Code worker delegates only a readonly job through its Cospan parent',
  withFixture(({ home, run, jobStatus }) => {
    const plugin = path.join(home, '.commandcode', 'plugins', 'cospan');
    const argsFile = path.join(home, 'invocation.json');
    const nestedLog = path.join(home, 'nested.json');
    fs.mkdirSync(plugin, { recursive: true });
    fs.writeFileSync(path.join(plugin, 'cospan-managed.json'), '{}');
    const cfgDir = path.join(home, '.cospan');
    fs.mkdirSync(cfgDir);
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({
        defaults: { cmd: { permissions: 'unrestricted' } },
      })
    );
    const origin = run(
      ['send', '--to', 'claude', '--raw', '--json', '--prompt', 'fixture:start-cmd-chain'],
      {
        env: {
          CLAUDE_BIN: FAKE_FILES.claude,
          COSPAN_CMD_DELEGATION: '1',
          FAKE_CMD_NESTED_LOG: nestedLog,
          FAKE_CMD_ARGS_PATH: argsFile,
        },
      }
    );
    assert.equal(origin.code, 0, origin.stderr);
    const originId = JSON.parse(origin.stdout).job_id;
    const result = run(['wait', originId, '--timeout', '20s']);
    assert.equal(result.code, 0, result.stdout || result.stderr);
    const rows = run(['status']).stdout;
    const idFor = (target) =>
      rows
        .split('\n')
        .find((line) => line.startsWith(`${target}-`))
        ?.split(' ')[0];
    const parent = idFor('cmd');
    assert.equal(jobStatus(parent).parent_job_id, originId);
    const attempts = JSON.parse(fs.readFileSync(nestedLog, 'utf8'));
    assert.match(attempts[0].err, /repeated harness/);
    assert.match(attempts[1].err, /must be read-only/);
    const argList = JSON.parse(fs.readFileSync(argsFile, 'utf8')).args;
    assert.ok(argList.includes('--yolo'));
    assert.ok(argList.includes('--plugin-dir'));
    assert.ok(!argList.includes('--trust'));
    const child = jobStatus(JSON.parse(attempts.at(-1).out).job_id);
    assert.equal(child.parent_job_id, parent);
    assert.equal(child.permissions, 'restricted');
    assert.equal(child.readonly, true);
    assert.equal(jobStatus(idFor('agy')).parent_job_id, child.id);
  })
);

test(
  'Command Code cancellation cleans up a spawned descendant',
  withFixture(async ({ home, run, send }) => {
    const file = path.join(home, 'descendant.pid');
    const id = send('fixture:delay', ['--readonly'], { env: { FAKE_CMD_CHILD_PID_FILE: file } });
    for (let i = 0; i < 80 && !fs.existsSync(file); i++) await delay(25);
    assert.ok(fs.existsSync(file), 'fake Command Code did not spawn its child');
    const pid = Number(fs.readFileSync(file, 'utf8'));
    try {
      assert.ok(processIdentity(pid), 'descendant is visible before cancel');
      const canceled = run(['cancel', id]);
      assert.equal(canceled.code, 0, canceled.stderr);
      assert.equal(run(['wait', id, '--timeout', '10s']).code, 4);
      assert.equal(processIdentity(pid), null, 'descendant is gone after cancel');
    } finally {
      // Keep the fixture leak-free if a platform cannot inspect or kill the process group.
      try {
        process.kill(pid);
      } catch {}
    }
  })
);
