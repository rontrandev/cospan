// Run with --unrestricted after authorizing Command Code to edit this workspace.
// eslint-disable-next-line import-x/extensions -- public package export
import { agent, orchestrate, refine } from 'cospan/flow';

const planner = agent('claude/sonnet', { readonly: true });
const implementer = agent('cmd');
const reviewer = agent('codex/sol', { readonly: true });
const verifier = agent('agy/hydrogen', { readonly: true });

export default async ({ prompt }) => {
  const plan = await planner.run(
    `Plan this task. Return concrete acceptance checks.\n\n${prompt}`,
    {
      stage: 'plan',
    }
  );
  const implementation = await implementer.run(
    `Implement the change and run focused tests.\n\nTask\n${prompt}\n\nPlan\n${plan.text}`,
    { stage: 'implementation' }
  );

  // refine calls Codex to review and resumes the Command Code session to fix findings
  // when needed, and runs a final Codex review of those fixes.
  const reviewed = await refine(implementation, {
    evaluator: reviewer,
    criteria: `Check correctness and regression coverage for:\n${prompt}`,
    maxRounds: 1,
    stage: 'review-and-fix',
  });
  if (!reviewed.passed) return `Review requires attention.\n\n${reviewed.summary}`;

  // Optional dynamic second opinion. Codex can decide whether to spawn the readonly worker.
  if (process.env.COSPAN_EXAMPLE_DYNAMIC_REVIEW === '1') {
    await orchestrate('Use the independent Command Code worker to spot-check the finished diff.', {
      lead: agent('codex/sol'),
      workers: { worker: agent('cmd', { readonly: true }) },
      stage: 'spot-check',
    });
  }

  return verifier.run(
    `Independently verify the final diff against the plan. Report which checks you can confirm ` +
      `by inspection, and identify any checks that still require execution.\n\n${plan.text}`,
    { stage: 'final-verification' }
  );
};
