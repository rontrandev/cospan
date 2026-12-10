import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { buildSpawnCommand } from '../../runtime/targets/registry.mjs';
import {
  COSPAN_BIN_PATH,
  PACKAGE_ROOT,
  PACKAGE_VERSION,
} from '../../runtime/targets/package-bin.mjs';
import { cospanHomeDir } from '../../runtime/targets/config.mjs';
import { renderCodexDrawReference } from './codex-draw-reference.mjs';
import { renderCodexFlowSkill } from './flow-skill-template.mjs';
import {
  MOUNTABLE_TARGET_IDS,
  renderCodexHostJobsSkill,
  renderCodexHostTargetSkill,
  renderGrokSearchReference,
} from './templates.mjs';

const MARKER = 'cospan-managed.json';

function directoryDigest(root) {
  const hash = createHash('sha256');
  const entries = fs.readdirSync(root, { recursive: true, withFileTypes: true });
  const files = entries
    .filter((entry) => !entry.isDirectory())
    .map((entry) => {
      const file = path.join(entry.parentPath || entry.path, entry.name);
      if (!entry.isFile())
        throw new Error('Cospan plugin contains an unexpected non-regular file.');
      return path.relative(root, file);
    });
  for (const file of files.sort()) {
    if (file === MARKER) continue;
    hash.update(JSON.stringify(file));
    hash.update(
      createHash('sha256')
        .update(fs.readFileSync(path.join(root, file)))
        .digest()
    );
  }
  return hash.digest('hex');
}

function requireManagedDirectory(dir) {
  if (!fs.existsSync(dir)) return;
  try {
    if (fs.lstatSync(dir).isSymbolicLink()) throw new Error('Symlinked plugin directory');
    const marker = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8'));
    if (marker.owner === 'cospan' && marker.digest === directoryDigest(dir)) return;
  } catch {}
  throw new Error(
    `Refusing to overwrite Command Code plugin files in ${dir}; preserve them first.`
  );
}

function requireCanonicalInstall(pluginDir) {
  requireManagedDirectory(pluginDir);
  const parent = path.dirname(pluginDir);
  if (!fs.existsSync(parent)) return;
  for (const sibling of fs.readdirSync(parent)) {
    if (sibling === path.basename(pluginDir)) continue;
    const siblingRoot = path.join(parent, sibling);
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(siblingRoot, 'plugin.json'), 'utf8'));
    } catch {}
    if (manifest?.name === 'cospan') {
      throw new Error(`Refusing to replace the existing Cospan plugin at ${siblingRoot}.`);
    }
  }
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function adaptSkill(content, name) {
  return content
    .replace(/^name: .*$/m, `name: ${name}`)
    .replaceAll('$cospan:', 'cospan-')
    .replaceAll('inside Codex', 'inside Command Code')
    .replaceAll('(Codex Host Protocol)', '(Command Code Host Protocol)')
    .replaceAll('cospan_', 'mcp__cospan_cospan__cospan_')
    .replace(
      '---\n\n',
      '---\n\nDelegate only when the user or applicable instructions authorize delegation.\n\n'
    );
}

export function installForCmdHost({
  discovered,
  force = false,
  cospanBin = COSPAN_BIN_PATH,
  bundleRoot = path.join(cospanHomeDir(), 'cmd-plugin'),
  cmdBin = discovered.cmd?.binary,
} = {}) {
  requireManagedDirectory(bundleRoot);
  const pluginDir = path.join(os.homedir(), '.commandcode', 'plugins', 'cospan');
  if (cmdBin) requireCanonicalInstall(pluginDir);
  const skillsRoot = path.join(bundleRoot, 'skills');
  fs.rmSync(skillsRoot, { recursive: true, force: true });
  const mounted = MOUNTABLE_TARGET_IDS.filter((id) => force || discovered[id]?.installed);
  for (const targetId of mounted) {
    const skillDir = path.join(skillsRoot, `cospan-${targetId}`);
    write(
      path.join(skillDir, 'SKILL.md'),
      adaptSkill(renderCodexHostTargetSkill({ targetId, cospanBin }), `cospan-${targetId}`)
    );
    if (targetId === 'codex') {
      write(
        path.join(skillDir, 'references', 'draw.md'),
        adaptSkill(renderCodexDrawReference({ hostMode: 'mcp', cospanBin }), 'cospan-codex')
      );
    }
    if (targetId === 'grok') {
      write(path.join(skillDir, 'references', 'live-search.md'), renderGrokSearchReference());
    }
  }
  write(
    path.join(skillsRoot, 'cospan-flow', 'SKILL.md'),
    adaptSkill(renderCodexFlowSkill({ cospanBin }), 'cospan-flow')
  );
  write(
    path.join(skillsRoot, 'cospan-jobs', 'SKILL.md'),
    adaptSkill(renderCodexHostJobsSkill(), 'cospan-jobs')
  );
  const source = path.join(PACKAGE_ROOT, 'src', 'mcp');
  for (const file of fs.readdirSync(source).filter((name) => name.endsWith('.mjs'))) {
    write(path.join(bundleRoot, 'mcp', file), fs.readFileSync(path.join(source, file)));
  }
  write(path.join(bundleRoot, 'mcp', 'cospan-runtime.json'), JSON.stringify({ cospanBin }) + '\n');
  write(
    path.join(bundleRoot, 'plugin.json'),
    JSON.stringify(
      {
        $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
        name: 'cospan',
        version: PACKAGE_VERSION,
        description: 'Cross-harness delegation and programmable workflows.',
      },
      null,
      2
    ) + '\n'
  );
  write(
    path.join(bundleRoot, 'mcp.json'),
    JSON.stringify(
      {
        $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
        mcpServers: {
          cospan: {
            type: 'stdio',
            command: 'node',
            env: { COSPAN_CALLER_HOST: 'cmd' },
            args: ['${PLUGIN_ROOT}/mcp/cospan-mcp.mjs'],
          },
        },
      },
      null,
      2
    ) + '\n'
  );
  write(
    path.join(bundleRoot, MARKER),
    JSON.stringify({ owner: 'cospan', digest: directoryDigest(bundleRoot) }) + '\n'
  );
  const registration = { attempted: Boolean(cmdBin), ok: false };
  if (!cmdBin) registration.stderr = 'Install Command Code or set CMD_BIN, then retry.';
  if (cmdBin) {
    const command = buildSpawnCommand(cmdBin, ['plugins', 'add', bundleRoot]);
    const result = spawnSync(command.cmd, command.args, {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
      windowsVerbatimArguments: Boolean(command.windowsVerbatimArguments),
    });
    Object.assign(registration, {
      ok: result.status === 0,
      status: result.status,
      stdout: (result.stdout || '').trim(),
      stderr: (result.stderr || result.error?.message || '').trim(),
    });
  }
  return {
    host: 'cmd',
    bundleRoot,
    pluginDir,
    skills: [...mounted.map((id) => `cospan-${id}`), 'cospan-flow', 'cospan-jobs'],
    registration,
  };
}
