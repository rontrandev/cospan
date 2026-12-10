import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { realpathNative } from '../targets/config.mjs';
import { liveJobStatus } from './store.mjs';

const MAX_CHAIN = 4;
const MAX_CHILDREN = 4;

export function inheritedDelegation() {
  try {
    const lineage = JSON.parse(process.env.COSPAN_WORKER_LINEAGE || 'null');
    return Array.isArray(lineage?.targets) && lineage.targets.length ? lineage : null;
  } catch {
    return null;
  }
}

export function insideCmdWorker() {
  return inheritedDelegation()?.targets.includes('cmd') || false;
}

export function cmdDelegationPlugin({ target, readonly, permissions }) {
  if (
    target !== 'cmd' ||
    readonly ||
    permissions !== 'unrestricted' ||
    process.env.COSPAN_CMD_DELEGATION !== '1'
  )
    return null;
  const dir = path.join(os.homedir(), '.commandcode', 'plugins', 'cospan');
  if (!fs.existsSync(path.join(dir, 'cospan-managed.json'))) {
    throw new Error('Command Code delegation requires `cospan install --host cmd`.');
  }
  return dir;
}

export function checkDelegationRequest({ target, root, readonly, lineage }) {
  if (!lineage || (!lineage.targets.includes('cmd') && target !== 'cmd')) return;
  if (lineage.targets.length >= MAX_CHAIN || lineage.targets.includes(target)) {
    throw new Error('Cospan delegation rejected a repeated harness or a chain over four turns.');
  }
  if (realpathNative(root) !== realpathNative(lineage.root)) {
    throw new Error('Command Code worker delegation must stay in the same workspace.');
  }
  if (!lineage.targets.includes('cmd')) return;
  if (!lineage.cmdEnabled) throw new Error('Command Code worker delegation is disabled.');
  if (!readonly) throw new Error('Command Code worker descendants must be read-only.');
}

export function checkDelegationAdmission(jobs, { id, target, conversationId, prior, lineage }) {
  if (target === 'cmd' && conversationId) {
    const active = jobs.some(
      (job) =>
        job.id !== id &&
        job.target === target &&
        job.conversation_id === conversationId &&
        liveJobStatus(job) === 'running'
    );
    if (active) throw new Error('A Command Code job is already using this native session.');
  }
  if (!lineage || (!lineage.targets.includes('cmd') && target !== 'cmd')) return null;
  const parent = jobs.find((job) => job.id === lineage.parentId);
  if (!parent || parent.cancel_requested_at || liveJobStatus(parent) !== 'running') {
    throw new Error('The parent Cospan worker is no longer accepting delegated jobs.');
  }
  if ((parent.delegated_job_count || 0) >= MAX_CHILDREN) {
    throw new Error('Command Code orchestration allows at most four child jobs per worker.');
  }
  if (prior && !jobs.some((job) => job.id === prior.id && job.parent_job_id === parent.id)) {
    throw new Error('A Command Code worker may only resume or restart its own child jobs.');
  }
  parent.delegated_job_count = (parent.delegated_job_count || 0) + 1;
  return {
    parent_job_id: parent.id,
    owner_pid: parent.pid,
    owner_identity: parent.worker_identity,
  };
}

export function workerLineage(spec) {
  const inherited = spec.delegation_lineage;
  return JSON.stringify({
    targets: [...(inherited?.targets || []), spec.target].slice(-MAX_CHAIN),
    parentId: spec.id,
    root: inherited?.targets.includes('cmd') ? inherited.root : spec.root,
    cmdEnabled: Boolean(spec.cmd_plugin_dir || inherited?.cmdEnabled),
  });
}
