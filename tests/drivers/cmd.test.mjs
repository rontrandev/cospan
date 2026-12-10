import test from 'node:test';
import assert from 'node:assert/strict';
import { cmdDriver } from '../../src/runtime/drivers/cmd.mjs';
import { resolveTargetBinary } from '../../src/runtime/targets/registry.mjs';
import { createParser } from '../../src/runtime/observation.mjs';

test('Command Code permission and native model flags', () => {
  assert.throws(
    () => cmdDriver.buildInvocation({ prompt: 'hi', workspace: '/tmp' }),
    /restricted writable/
  );
  const read = cmdDriver.buildInvocation({
    kind: 'ask',
    prompt: 'hi',
    workspace: '/tmp',
    permissions: 'unrestricted',
  });
  assert.ok(read.args.includes('plan'));
  assert.ok(read.args.includes('--safe-mode'));
  assert.ok(!read.args.includes('--yolo'));
  const write = cmdDriver.buildInvocation({
    prompt: 'hi',
    workspace: '/tmp',
    permissions: 'unrestricted',
    model: 'provider/model',
    effort: 'off',
  });
  assert.ok(write.args.includes('--yolo'));
  assert.ok(write.args.includes('provider/model'));
  assert.equal(
    cmdDriver.resolveConfig({ model: 'provider/model', effort: 'off' }).model,
    'provider/model'
  );
});

test('Command Code parses final result and fails closed on errors or missing result', () => {
  const success = [
    { type: 'event', event: { type: 'run_start', sessionId: 'abc' } },
    {
      type: 'result',
      subtype: 'success',
      sessionId: 'abc',
      finalText: 'done',
      usage: { input: 1 },
    },
  ]
    .map(JSON.stringify)
    .join('\n');
  assert.equal(
    cmdDriver.parseForegroundOutput({ stdout: success, stderr: '', exitCode: 0 }).response,
    'done'
  );
  assert.throws(
    () =>
      cmdDriver.parseForegroundOutput({
        stdout: '{"type":"result","subtype":"max_turns"}',
        stderr: '',
        exitCode: 0,
      }),
    /max_turns/
  );
  assert.throws(
    () => cmdDriver.parseForegroundOutput({ stdout: '', stderr: '', exitCode: 0 }),
    /completed turn/
  );
});

test('Command Code incrementally projects UTF-8 tools and retains only final text', () => {
  const ids = [];
  const session = cmdDriver.createStreamSession({ onConversation: (id) => ids.push(id) });
  const parser = createParser(session.acceptEvent, session.warn);
  const frames = [
    { type: 'event', event: { type: 'run_start', sessionId: 'session-a' } },
    { type: 'event', event: { type: 'tool_running', toolCallId: '1', toolName: 'read_file' } },
    { type: 'event', event: { type: 'tool_update', toolCallId: '1', partial: 'đang đọc' } },
    { type: 'event', event: { type: 'new_event_from_future' } },
    { type: 'event', event: { type: 'text_delta', delta: 'draft' } },
    { type: 'result', subtype: 'success', sessionId: 'session-a', finalText: 'đã xong' },
  ];
  const raw = Buffer.from('{ malformed\r\n' + frames.map(JSON.stringify).join('\r\n'));
  for (const byte of raw) parser.write(Buffer.from([byte]));
  parser.end();
  const outcome = session.finalize({ exitCode: 0 });
  const observed = session.snapshot();
  assert.deepEqual(ids, ['session-a']);
  assert.equal(outcome.payload.response, 'đã xong');
  assert.match(JSON.stringify(observed), /đang đọc/);
  assert.match(JSON.stringify(observed), /Malformed record/);
});

test('Command Code normalizes native failures and requires a confirmed resume', () => {
  for (const [exitCode, kind] of [
    [3, 'auth'],
    [4, 'permission_denied'],
    [5, 'rate_limited'],
    [6, 'network'],
    [7, 'server'],
    [8, 'max_turns'],
    [9, 'no_response'],
    [10, 'insufficient_credits'],
    [130, 'interrupted'],
  ]) {
    const session = cmdDriver.createStreamSession();
    session.acceptEvent({ type: 'result', subtype: 'error', error: 'native detail' });
    const outcome = session.finalize({ exitCode });
    assert.equal(outcome.native.error_kind, kind);
    assert.equal(outcome.native.exit_code, exitCode);
    assert.equal(outcome.payload, null);
    assert.match(outcome.streamFailure, /native detail/);
  }
  const resumed = cmdDriver.createStreamSession({ expectedConversationId: 'session-a' });
  resumed.acceptEvent({ type: 'result', subtype: 'success', finalText: 'unconfirmed session' });
  assert.equal(resumed.finalize({ exitCode: 0 }).reason, 'target_error');
  const canceled = cmdDriver.createStreamSession();
  assert.equal(canceled.finalize({ exitCode: 130, stopReason: 'canceled' }).reason, 'canceled');
});

test('Command Code respects binary overrides', () => {
  const before = process.env.CMD_BIN;
  try {
    const custom = '/tmp/custom-command-code.mjs';
    process.env.CMD_BIN = custom;
    assert.equal(resolveTargetBinary('cmd'), custom);
  } finally {
    if (before === undefined) delete process.env.CMD_BIN;
    else process.env.CMD_BIN = before;
  }
});

test(
  'Command Code never accepts the Windows command interpreter override',
  { skip: process.platform !== 'win32' },
  () => {
    const before = process.env.CMD_BIN;
    try {
      process.env.CMD_BIN = process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe';
      assert.equal(resolveTargetBinary('cmd'), null);
    } finally {
      if (before === undefined) delete process.env.CMD_BIN;
      else process.env.CMD_BIN = before;
    }
  }
);
