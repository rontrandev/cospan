#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('1.96.1');
} else if (args.includes('--help')) {
  console.log(
    '--print --output-format --skip-onboarding --no-auto-update --resume --model ' +
      '--effort --permission-mode --yolo --safe-mode --no-plugins --plugin-dir --list-models ' +
      '--no-skills'
  );
} else if (args.includes('--list-models')) {
  console.log('deepseek/deepseek-v4.1-flash      Example model');
} else {
  await run();
}

async function run() {
  const prompt = fs.readFileSync(0, 'utf8');
  const resume = args.indexOf('--resume');
  const sessionId = resume < 0 ? randomUUID() : args[resume + 1];
  function event(type, fields) {
    console.log(JSON.stringify({ type: 'event', event: { type, ...fields } }));
  }
  event('run_start', { sessionId });
  event('tool_running', {
    toolCallId: 'read-1',
    toolName: 'read_file',
    description: 'Read README',
  });
  event('unhandled_event', { futureField: true });
  if (process.env.FAKE_CMD_CHILD_PID_FILE) {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    fs.writeFileSync(process.env.FAKE_CMD_CHILD_PID_FILE, String(child.pid));
  }
  if (prompt.includes('fixture:delay')) await new Promise((resolve) => setTimeout(resolve, 2500));
  if (prompt.includes('fixture:nested')) {
    const results = [];
    for (const [target, readonly] of [
      ['cmd', true],
      ['codex', false],
      ['codex', true],
    ]) {
      const child = spawnSync(
        process.execPath,
        [
          process.env.FAKE_COSPAN_BIN,
          'send',
          '--to',
          target,
          '--raw',
          '--json',
          ...(readonly ? ['--readonly'] : []),
          '--prompt',
          'Nested worker',
        ],
        { encoding: 'utf8', windowsHide: true }
      );
      results.push({ code: child.status, out: child.stdout, err: child.stderr });
    }
    fs.writeFileSync(process.env.FAKE_CMD_NESTED_LOG, JSON.stringify(results));
    const launched = JSON.parse(results.at(-1).out).job_id;
    const waited = spawnSync(process.execPath, [process.env.FAKE_COSPAN_BIN, 'wait', launched], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (waited.status !== 0) throw new Error(waited.stdout || waited.stderr);
  }
  event('tool_completed', { toolCallId: 'read-1', toolName: 'read_file', result: 'ok' });
  event('text_delta', { delta: 'Command Code response' });
  if (process.env.FAKE_CMD_ARGS_PATH) {
    fs.writeFileSync(
      process.env.FAKE_CMD_ARGS_PATH,
      JSON.stringify({ args, cwd: process.cwd(), prompt })
    );
  }
  console.log(
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      sessionId,
      stopReason: 'end_turn',
      finalText: 'Command Code response',
      usage: { inputTokens: 12, outputTokens: 4 },
      durationMs: 10,
    })
  );
}
