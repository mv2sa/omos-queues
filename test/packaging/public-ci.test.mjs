import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import path from 'node:path';
import { REPO_ROOT } from './helpers/fixture.mjs';

test('public CI is read-only safe and does not publish artifacts', async () => {
  const workflow = await fs.readFile(path.join(REPO_ROOT, '.github/workflows/check.yml'), 'utf8');
  assert.match(workflow, /pull_request:/);
  assert.match(workflow, /branches: \[main\]/);
  assert.doesNotMatch(workflow, /pull_request_target|upload-artifact|release|secrets\.|workflow_dispatch/);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /bun install --frozen-lockfile/);
  assert.match(workflow, /bun run check/);
  for (const action of ['actions/checkout', 'actions/setup-node', 'oven-sh/setup-bun']) {
    assert.match(workflow, new RegExp(`uses:\\s+${action}@[0-9a-f]{40}\\b`));
  }
  for (const match of workflow.matchAll(/uses:\s+(\S+)/g)) {
    assert.match(match[1], /@[0-9a-f]{40}$/, `Action must be pinned to a 40-char commit SHA: ${match[1]}`);
  }
});
