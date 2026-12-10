import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installForCmdHost } from '../../src/hosts/install/cmd-host.mjs';
import { TARGET_MODEL_SHORTCUTS } from '../../src/runtime/targets/config.mjs';
import { withBoardDom, settle, jobListing } from '../helpers/board-dom.mjs';
import { rmTree } from '../helpers/windows.mjs';

test('Command Code bundle uses Agent Plugin format and keeps unrelated settings', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cospan-cmd-plugin-'));
  try {
    const bundleRoot = path.join(root, 'bundle');
    const settings = path.join(root, 'settings.json');
    fs.writeFileSync(settings, '{"theme":"custom"}\n');
    const discovered = Object.fromEntries(
      Object.keys(TARGET_MODEL_SHORTCUTS).map((id) => [id, { installed: true }])
    );
    const result = installForCmdHost({ discovered, bundleRoot, cmdBin: null, force: true });
    const manifest = JSON.parse(fs.readFileSync(path.join(bundleRoot, 'plugin.json'), 'utf8'));
    const mcp = JSON.parse(fs.readFileSync(path.join(bundleRoot, 'mcp.json'), 'utf8'));
    assert.equal(manifest.name, 'cospan');
    assert.equal(mcp.mcpServers.cospan.type, 'stdio');
    assert.equal(mcp.mcpServers.cospan.args[0], '${PLUGIN_ROOT}/mcp/cospan-mcp.mjs');
    assert.ok(result.skills.includes('cospan-cmd'));
    assert.ok(result.skills.includes('cospan-flow'));
    for (const id of Object.keys(TARGET_MODEL_SHORTCUTS)) {
      const skill = fs.readFileSync(
        path.join(bundleRoot, 'skills', `cospan-${id}`, 'SKILL.md'),
        'utf8'
      );
      assert.match(skill, new RegExp(`^name: cospan-${id}$`, 'm'));
      assert.match(
        skill,
        /Delegate only when the user or applicable instructions authorize delegation/
      );
      assert.match(skill, /mcp__cospan_cospan__cospan_send/);
    }
    installForCmdHost({ discovered, bundleRoot, cmdBin: null, force: true });
    assert.equal(fs.readFileSync(settings, 'utf8'), '{"theme":"custom"}\n');
    const custom = path.join(bundleRoot, 'skills', 'cospan-cmd', 'SKILL.md');
    fs.appendFileSync(custom, '\nCustom skill policy\n');
    assert.throws(
      () => installForCmdHost({ discovered, bundleRoot, cmdBin: null, force: true }),
      /Refusing to overwrite/
    );
    assert.match(fs.readFileSync(custom, 'utf8'), /Custom skill policy/);
  } finally {
    rmTree(root);
  }
});

test('CospanBoard renders Command Code jobs with their own icon', async () => {
  await withBoardDom(async ({ CospanBoard, container }) => {
    const board = CospanBoard.mount(container, {
      host: 'agy',
      getInitialState: () => ({ workspaceLabel: '/ws', sessionId: 's1' }),
      ...jobListing(() => [
        { id: 'cmd-example', target: 'cmd', status: 'done', caller_match: true },
      ]),
    });
    await settle();
    const card = container.querySelector('.cospan-task-card');
    assert.ok(card);
    assert.match(card.innerHTML, /#334155/i);
    board.destroy();
  });
});
