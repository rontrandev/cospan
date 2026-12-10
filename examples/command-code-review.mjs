// Run with: cospan flow examples/command-code-review.mjs --prompt "Review the current changes"
// eslint-disable-next-line import-x/extensions -- public package export
import { agent } from 'cospan/flow';

const commandCode = agent('cmd', { readonly: true });
const codex = agent('codex', { readonly: true });

export default async ({ prompt }) => {
  const [commandReview, codexReview] = await Promise.all([
    commandCode.run(prompt, { stage: 'command-code-review' }),
    codex.run(prompt, { stage: 'codex-review' }),
  ]);
  return `# Command Code\n\n${commandReview.text}\n\n# Codex\n\n${codexReview.text}`;
};
