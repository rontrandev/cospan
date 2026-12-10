// Run with: cospan flow examples/command-code-orchestrate.mjs --wait --prompt "Review changes"
// eslint-disable-next-line import-x/extensions -- public package export
import { agent, orchestrate } from 'cospan/flow';

const lead = agent('codex');
const commandCode = agent('cmd', {
  readonly: true,
  description: 'Review the task independently with Command Code.',
});

export default async ({ prompt }) =>
  orchestrate(prompt, { lead, workers: { worker: commandCode }, stage: 'review' });
