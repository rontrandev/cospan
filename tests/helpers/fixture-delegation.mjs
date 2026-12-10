import { spawnSync } from 'node:child_process';

export function fixtureDelegate(target, prompt, readonly) {
  const send = spawnSync(
    process.execPath,
    [
      process.env.FAKE_COSPAN_BIN,
      'send',
      '--to',
      target,
      '--raw',
      '--json',
      '--prompt',
      prompt,
      ...(readonly ? ['--readonly'] : ['--unrestricted']),
    ],
    { encoding: 'utf8', windowsHide: true }
  );
  if (send.status !== 0) throw new Error(send.stderr);
  const { job_id: id } = JSON.parse(send.stdout);
  const wait = spawnSync(
    process.execPath,
    [process.env.FAKE_COSPAN_BIN, 'wait', id, '--timeout', '15s'],
    { encoding: 'utf8', windowsHide: true }
  );
  if (wait.status !== 0) throw new Error(wait.stdout || wait.stderr);
  return id;
}
