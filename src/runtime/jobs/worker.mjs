import fs from 'node:fs';
import path from 'node:path';
import {
  computePorcelainDelta,
  FOOTER_DELTA_HEADER,
  FOOTER_WARNING_HEADER,
  gitBranch,
  gitPorcelain,
  wrapPrompt,
} from './envelope.mjs';
import { getDriver } from '../drivers/index.mjs';
import { runStreaming } from './stream-worker.mjs';
import { buildSpawnCommand, resolveTargetBinary } from '../targets/registry.mjs';
import {
  loadEffectiveConfig,
  resolveEffectivePermissions,
  resolveJobModelAndEffort,
} from '../targets/config.mjs';
import { die, durationToMs } from './contract.mjs';
import {
  checkDelegationAdmission,
  checkDelegationRequest,
  cmdDelegationPlugin,
  inheritedDelegation,
  workerLineage,
} from './delegation.mjs';
import {
  finishJob,
  makeJobId,
  repoRoot,
  updateJob,
  updateState,
  workspaceStateDir,
} from './store.mjs';
import {
  buildJobArtifactPaths,
  resolveJobAttribution,
  runWorkerLifecycle,
  spawnDetachedWorkerProcess,
} from './worker-shared.mjs';

function buildInitialJobRecord(p) {
  return {
    id: p.id,
    target: p.driverId,
    ...p.baseMeta,
    status: 'running',
    pid: p.pid,
    worker_identity: null,
    started_at: new Date().toISOString(),
    conversation_id: p.conversationId,
    ...(p.continuedFrom ? { continued_from: p.continuedFrom } : {}),
    ...(p.restartedFrom ? { restarted_from: p.restartedFrom } : {}),
    ...p.paths,
  };
}

function resolveRequiredTargetBinary(driver) {
  const binary = resolveTargetBinary(driver.id);
  if (!binary) {
    const hint = driver.installHint || '';
    die(`target CLI "${driver.id}" is not installed or not found on PATH.\n${hint}`);
  }
  return binary;
}

function resolveJobLaunchPolicy({
  root,
  explicitConfigPath,
  target,
  readonly,
  permissions,
  conversationId,
  prior,
  cwd,
}) {
  const lineage = inheritedDelegation();
  const { config, overrides } = loadEffectiveConfig({ workspaceRoot: root, explicitConfigPath });
  checkDelegationRequest({ target, root, readonly, lineage });
  const configuredPermissions = resolveEffectivePermissions(config, target);
  const effectivePermissions = lineage?.targets.includes('cmd')
    ? 'restricted'
    : permissions || configuredPermissions;
  if (
    target === 'cmd' &&
    !readonly &&
    (effectivePermissions !== 'unrestricted' ||
      (lineage &&
        (configuredPermissions !== 'unrestricted' ||
          overrides['defaults.cmd.permissions']?.scope === 'explicit')))
  ) {
    die(
      'Command Code headless writes require --unrestricted or trusted defaults.cmd.permissions. ' +
        'Dispatch from another worker requires the trusted configuration setting.'
    );
  }
  const pluginDir = cmdDelegationPlugin({ target, readonly, permissions: effectivePermissions });
  if (
    target === 'cmd' &&
    conversationId &&
    prior?.cwd &&
    fs.realpathSync(cwd) !== fs.realpathSync(prior.cwd)
  ) {
    die('Command Code continuation requires the original working directory.');
  }
  return { config, effectivePermissions, lineage, pluginDir };
}

export function launchDetachedJob(opts) {
  const {
    target,
    prompt,
    readonly,
    permissions = null,
    explicitConfigPath = null,
    raw,
    model,
    effort,
    timeout,
    prior = null,
    conversationId = null,
    continuedFrom = null,
    restartedFrom = null,
    callerHost = null,
    callerSessionId = null,
    env = null,
    flowMeta = null,
    cwd = process.cwd(),
  } = opts;
  const driver = getDriver(target);
  const binary = resolveRequiredTargetBinary(driver);
  const root = repoRoot(cwd);
  const { config, effectivePermissions, lineage, pluginDir } = resolveJobLaunchPolicy({
    root,
    explicitConfigPath,
    target: driver.id,
    readonly,
    permissions,
    conversationId,
    prior,
    cwd,
  });
  const resolvedCfg = resolveJobModelAndEffort({ driver, model, effort, config, prior });
  const id = makeJobId(driver.id);
  const paths = buildJobArtifactPaths(path.join(workspaceStateDir(root), 'jobs'), id);

  const baseMeta = {
    readonly: Boolean(readonly),
    permissions: effectivePermissions,
    raw: Boolean(raw),
    model: resolvedCfg.model,
    effort: resolvedCfg.effort,
    model_inherit: resolvedCfg.model === null,
    effort_inherit: driver.id !== 'agy' && resolvedCfg.effort === null,
    timeout,
    cwd,
    ...resolveJobAttribution(callerHost, callerSessionId, flowMeta),
  };
  const spec = {
    id,
    target: driver.id,
    binary,
    prompt,
    ...baseMeta,
    conversation_id: conversationId,
    continued_from: continuedFrom,
    restarted_from: restartedFrom,
    ...(env ? { env } : {}),
    ...(lineage ? { delegation_lineage: lineage } : {}),
    ...(pluginDir ? { cmd_plugin_dir: pluginDir } : {}),
    root,
    created_at: new Date().toISOString(),
  };
  return startDetachedJob({ spec, baseMeta, paths, prior, lineage });
}

function startDetachedJob({ spec, baseMeta, paths, prior, lineage }) {
  const { id, target, cwd, root, conversation_id: conversationId } = spec;

  function spawnJob(parent) {
    if (parent) {
      Object.assign(baseMeta, parent);
      Object.assign(spec, parent);
    }
    fs.writeFileSync(paths.spec_file, JSON.stringify(spec, null, 2) + '\n');
    const child = spawnDetachedWorkerProcess(id, cwd, paths.log_file);
    return buildInitialJobRecord({
      id,
      driverId: target,
      baseMeta,
      pid: child.pid,
      conversationId,
      continuedFrom: spec.continued_from,
      restartedFrom: spec.restarted_from,
      paths,
    });
  }

  if (lineage?.targets.includes('cmd') || (target === 'cmd' && (conversationId || lineage))) {
    return updateState((state) => {
      const parent = checkDelegationAdmission(state.jobs, {
        id,
        target,
        conversationId,
        prior,
        lineage,
      });
      const record = spawnJob(parent);
      state.jobs.push(record);
      return record;
    }, root);
  }

  const record = spawnJob(null);
  updateState((state) => {
    state.jobs.push(record);
  }, root);
  return record;
}

function appendWorkspaceDeltaReport(baseDeliverable, spec, delta, initialWarnings) {
  let deliverable = baseDeliverable;
  let hasWarnings = initialWarnings;
  if (spec.readonly && delta.length > 0) {
    hasWarnings = true;
    deliverable +=
      `\n\n---\n${FOOTER_WARNING_HEADER} Job ran with --readonly, ` +
      'but working-tree changes were detected during execution:\n' +
      delta.map((d) => `- ${d}`).join('\n');
  } else if (!spec.readonly && !spec.raw && delta.length > 0) {
    deliverable +=
      `\n\n---\n${FOOTER_DELTA_HEADER}\n` +
      delta
        .slice(0, 50)
        .map((d) => `- ${d}`)
        .join('\n') +
      (delta.length > 50 ? `\n- ... (${delta.length - 50} more)` : '');
  }
  return { deliverable, hasWarnings };
}

function finalizeCompletedWorkerJob({
  jobId,
  spec,
  driver,
  started,
  beforePorcelain,
  runResult,
  root,
}) {
  const delta = computePorcelainDelta(beforePorcelain, gitPorcelain(spec.cwd));
  const { deliverable, hasWarnings } = appendWorkspaceDeltaReport(
    (runResult.payload?.response || '').trimEnd(),
    spec,
    delta,
    Boolean(runResult.observationWarnings?.length)
  );
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  const effortTag = spec.effort ? ` effort=${spec.effort}` : '';
  const permTag = spec.permissions || 'unrestricted';
  const sessionTag = runResult.payload?.conversation_id || 'none';
  process.stderr.write(
    `[cospan] target=${driver.id} model=${spec.model || 'default'}${effortTag} ` +
      `permissions=${permTag} duration=${elapsed}s session=${sessionTag}\n`
  );

  const job = finishJob(
    jobId,
    deliverable + '\n',
    {
      status: 'done',
      warnings: hasWarnings,
      native: runResult.native,
      ...(runResult.payload?.usage ? { usage: runResult.payload.usage } : {}),
    },
    root
  );
  if (job.status === 'done' && !job.warnings && job.progress_file) {
    try {
      fs.unlinkSync(job.progress_file);
    } catch {}
  }
}

function rememberWorkerSession(jobId, driverId, convId, root) {
  updateState((state) => {
    const j = state.jobs.find((x) => x.id === jobId);
    if (j) j.conversation_id = convId;
    state.sessions[jobId] = {
      target: driverId,
      conversation_id: convId,
      updated_at: new Date().toISOString(),
    };
  }, root);
}

function buildWorkerTargetEnv(spec) {
  const flowEnv = spec.flow_id
    ? { COSPAN_FLOW_ID: spec.flow_id, COSPAN_PARENT_JOB_ID: spec.id }
    : null;
  const env = {
    ...process.env,
    ...flowEnv,
    ...spec.env,
    COSPAN_WORKER_LINEAGE: workerLineage(spec),
  };
  if (spec.target === 'cmd' || spec.delegation_lineage?.targets.includes('cmd')) {
    env.COSPAN_PARENT_JOB_ID = spec.id;
    env.COSPAN_CALLER_HOST = spec.target;
  }
  return env;
}

export async function cmdWorker(jobId) {
  const started = Date.now();
  await runWorkerLifecycle(jobId, {
    async run({ job, spec, root, signal }) {
      const driver = getDriver(spec.target);
      const beforePorcelain = gitPorcelain(spec.cwd);
      const wrappedPrompt = wrapPrompt({
        prompt: spec.prompt,
        cwd: spec.cwd,
        branch: gitBranch(spec.cwd),
        readonly: spec.readonly,
        preExistingPorcelain: beforePorcelain,
        isContinuation: Boolean(spec.conversation_id),
        raw: spec.raw,
      });
      const inv = driver.buildInvocation({
        kind: 'send',
        prompt: wrappedPrompt,
        model: spec.model,
        effort: spec.effort,
        timeout: spec.timeout,
        workspace: driver.id === 'cmd' ? spec.cwd : spec.root,
        pluginDir: spec.cmd_plugin_dir,
        readonly: spec.readonly,
        permissions: spec.permissions || 'unrestricted',
        conversationId: spec.conversation_id,
      });
      const spawnCmd = buildSpawnCommand(spec.binary, inv.args);
      const rememberSession = (convId) => {
        if (driver.id === 'cmd' && spec.conversation_id && convId !== spec.conversation_id) {
          throw new Error(
            'Command Code returned a different native session ID during continuation.'
          );
        }
        rememberWorkerSession(jobId, driver.id, convId, root);
      };

      const runResult = await runStreaming({
        driver,
        binary: spawnCmd.cmd,
        args: spawnCmd.args,
        windowsVerbatimArguments: Boolean(spawnCmd.windowsVerbatimArguments),
        stdinText: inv.stdinText,
        cwd: inv.cwd || spec.cwd,
        env: buildWorkerTargetEnv(spec),
        job,
        budget: durationToMs(spec.timeout),
        signal,
        update: (fields) => updateJob(jobId, fields, root),
        conversation: rememberSession,
      });
      if (runResult.payload?.conversation_id) rememberSession(runResult.payload.conversation_id);
      if (signal.aborted) {
        throw Object.assign(new Error('Execution canceled.'), {
          reason: 'canceled',
          native: runResult.native,
        });
      }
      finalizeCompletedWorkerJob({
        jobId,
        spec,
        driver,
        started,
        beforePorcelain,
        runResult,
        root,
      });
    },
  });
}
