import test from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPORT_FORMAT, EXPORT_VERSION, GUEST_CLIPBOARD_TEXT_MAX, GUEST_REQUEST_BODY_MAX,
  HOST_PROXY_BODY_MAX, MAX_IMPORT_BYTES, MAX_DRAFT_BYTES, BUILD_SKIP_REASON,
  buildQueueExport, parseQueueImport, planQueueImport, applyQueueImport,
} from '../../src/page/portability.js';
import { enumerateGroupsFromText } from '../../src/backend/config.js';
import {
  clone, pathKey, createEditor, replaceModels, makeDraft, previewBody, validateDraftChanges,
  bindMarketplaceView, stageMarketplaceSelection, beginMarketplacePick, applyMarketplacePick,
  beginPrimaryPick, applyPrimaryPick,
} from '../../src/page/editor-state.js';

const model = (id, variant = '') => ({ id, variant });

function makeGroup(path, models, extra = {}) {
  const isPreset = path[0] === 'presets';
  const isCouncil = path[0] === 'council';
  const name = path.at(-2);
  const label = isPreset ? `preset ${path[1]} · ${name}`
    : isCouncil ? `council ${path[2]} seat · ${name}`
      : `agent · ${name}`;
  const section = isPreset ? `Preset · ${path[1]}`
    : isCouncil ? `Council seats · ${path[2]}`
      : 'Agents';
  return {
    id: pathKey(path),
    path,
    name,
    label,
    section,
    kind: isPreset ? 'preset' : isCouncil ? 'council' : 'agent',
    defaultVariant: 'medium',
    models,
    readOnlyReason: null,
    ...extra,
  };
}

function makeEditor(groups, primarySlots = []) {
  return createEditor({
    target: { path: '/synthetic/omos.jsonc', logicalPath: '/synthetic/link.jsonc', generation: 'gen-1' },
    baseHash: 'a'.repeat(64),
    groups,
    primarySlots,
  });
}

test('buildQueueExport serializes editable queues in order, omits build primaries and read-only queues, and leaks zero metadata', () => {
  const editor = makeEditor([
    makeGroup(['agents', 'build', 'model'], [model('prov/build-a')]),
    makeGroup(['presets', 'default', 'build', 'model'], [model('prov/build-b')]),
    makeGroup(['presets', 'default', 'agents', 'build', 'model'], [model('prov/build-c')]),
    makeGroup(['council', 'presets', 'panel', 'build', 'model'], [model('prov/council-build', 'high')]),
    makeGroup(['agents', 'coder', 'model'], [model('prov/alpha'), model('prov/beta', 'max')], { defaultVariant: 'high' }),
    makeGroup(['presets', 'quality', 'reviewer', 'model'], [model('prov/gamma')], { readOnlyReason: 'Contains unexpanded environment placeholders.' }),
    makeGroup(['agents', 'too-long', 'model'], Array.from({ length: 51 }, (_, i) => model(`prov/m-${i}`))),
  ]);

  const result = buildQueueExport(editor);
  assert.equal(result.payload.format, EXPORT_FORMAT);
  assert.equal(result.payload.version, EXPORT_VERSION);
  assert.equal(result.queueCount, 2);
  assert.equal(result.includesUnsaved, false);
  assert.equal(result.clipboardMode, 'pretty');
  assert.equal(result.clipboardText, result.prettyJson);
  assert.deepEqual(result.payload.queues, [
    { path: ['council', 'presets', 'panel', 'build', 'model'], models: [{ id: 'prov/council-build', variant: 'high' }] },
    { path: ['agents', 'coder', 'model'], models: [{ id: 'prov/alpha' }, { id: 'prov/beta', variant: 'max' }] },
  ]);
  assert.deepEqual(result.omittedReadOnly, [
    { label: 'preset quality · reviewer', reason: 'Contains unexpanded environment placeholders.' },
    { label: 'agent · too-long', reason: 'This queue exceeds the 50-position editing limit. Its values are shown read-only.' },
  ]);

  // Verify zero leakage of host paths, hashes, generation, or defaultVariant.
  for (const forbidden of ['/synthetic/', 'a'.repeat(64), 'gen-1', 'defaultVariant', 'readOnlyReason', 'original']) {
    assert.equal(result.prettyJson.includes(forbidden), false, `export must not include ${forbidden}`);
  }

  // Dirty edit flips includesUnsaved and exports current in-editor models.
  replaceModels(editor, pathKey(['agents', 'coder', 'model']), [model('prov/edited', 'low')]);
  const dirtyResult = buildQueueExport(editor);
  assert.equal(dirtyResult.includesUnsaved, true);
  assert.deepEqual(dirtyResult.payload.queues[1].models, [{ id: 'prov/edited', variant: 'low' }]);
});

test('buildQueueExport refuses invalid local edits and names affected queues', () => {
  const editor = makeEditor([
    makeGroup(['agents', 'coder', 'model'], [model('prov/valid')]),
    makeGroup(['agents', 'reviewer', 'model'], [model('prov/valid')]),
  ]);
  editor.groups[0].models = [model('not-a-model-id')];
  editor.groups[1].models = [model('prov/ok', '${SECRET}')];
  assert.throws(
    () => buildQueueExport(editor),
    /agent · coder.*agent · reviewer/,
  );
});

test('buildQueueExport chooses pretty, compact, and manual-only clipboard modes around 32,000 chars', () => {
  const small = makeEditor([makeGroup(['agents', 'a', 'model'], [model('prov/small')])]);
  const smallOut = buildQueueExport(small);
  assert.equal(smallOut.clipboardMode, 'pretty');
  assert.equal(smallOut.clipboardText, smallOut.prettyJson);

  // Build an export whose prettyJson > 32000 while compactJson <= 32000.
  const mediumGroups = Array.from({ length: 170 }, (_, i) => makeGroup(
    ['agents', `agent-${String(i).padStart(3, '0')}`, 'model'],
    [model(`provider/model-${String(i).padStart(3, '0')}`), model(`provider/fallback-${String(i).padStart(3, '0')}`, 'high')],
  ));
  const mediumOut = buildQueueExport(makeEditor(mediumGroups));
  assert.ok(mediumOut.prettyJson.length > GUEST_CLIPBOARD_TEXT_MAX, `expected pretty > 32000, got ${mediumOut.prettyJson.length}`);
  assert.ok(mediumOut.compactJson.length <= GUEST_CLIPBOARD_TEXT_MAX, `expected compact <= 32000, got ${mediumOut.compactJson.length}`);
  assert.equal(mediumOut.clipboardMode, 'compact');
  assert.equal(mediumOut.clipboardText, mediumOut.compactJson);

  // Build an export whose compactJson > 32000.
  const largeGroups = Array.from({ length: 450 }, (_, i) => makeGroup(
    ['agents', `long-agent-name-${String(i).padStart(3, '0')}`, 'model'],
    [model(`provider-long/model-name-${String(i).padStart(3, '0')}`), model(`provider-long/fallback-name-${String(i).padStart(3, '0')}`, 'xhigh')],
  ));
  const largeOut = buildQueueExport(makeEditor(largeGroups));
  assert.ok(largeOut.compactJson.length > GUEST_CLIPBOARD_TEXT_MAX);
  assert.equal(largeOut.clipboardMode, 'manual-only');
  assert.equal(largeOut.clipboardText, null);
});

test('parseQueueImport validates envelope, bounds, prototype pollution, shapes, duplicates, and placeholders', () => {
  // Valid empty queues
  assert.deepEqual(parseQueueImport(JSON.stringify({ format: EXPORT_FORMAT, version: 1, queues: [] })), {
    format: EXPORT_FORMAT, version: 1, queues: [],
  });

  // Valid all 4 shapes + optional variant
  const valid = parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT,
    version: 1,
    queues: [
      { path: ['agents', 'coder', 'model'], models: [{ id: 'prov/a' }] },
      { path: ['presets', 'fast', 'coder', 'model'], models: [{ id: 'prov/b', variant: 'low' }] },
      { path: ['presets', 'deep', 'agents', 'reviewer', 'model'], models: [{ id: 'prov/c', variant: '' }] },
      { path: ['council', 'presets', 'panel', 'build', 'model'], models: [{ id: 'prov/d', variant: 'high' }] },
    ],
  }));
  assert.equal(valid.queues.length, 4);
  assert.deepEqual(valid.queues[0].models, [{ id: 'prov/a', variant: '' }]);

  // Empty / invalid JSON / size cap
  assert.throws(() => parseQueueImport(''), /Paste exported queues JSON/);
  assert.throws(() => parseQueueImport('   \n  '), /Paste exported queues JSON/);
  assert.throws(() => parseQueueImport('{bad'), /not valid JSON/);
  assert.throws(() => parseQueueImport(`{"a":"${'x'.repeat(MAX_IMPORT_BYTES)}"}`), /256 KiB/);
  assert.throws(() => parseQueueImport(' '.repeat(MAX_IMPORT_BYTES + 1)), /256 KiB/);

  // Envelope checks
  assert.throws(() => parseQueueImport('[]'), /top-level object/);
  assert.throws(() => parseQueueImport(JSON.stringify({ format: 'wrong', version: 1, queues: [] })), /Unsupported export format/);
  assert.throws(() => parseQueueImport(JSON.stringify({ format: EXPORT_FORMAT, version: 2, queues: [] })), /Unsupported export version/);
  assert.throws(() => parseQueueImport(JSON.stringify({ format: EXPORT_FORMAT, version: '1', queues: [] })), /Unsupported export version/);
  assert.throws(() => parseQueueImport(JSON.stringify({ format: EXPORT_FORMAT, version: 1, queues: [], extra: true })), /unexpected property "extra"/);

  // Prototype pollution in keys and path segments
  assert.throws(() => parseQueueImport('{"format":"omos-queues-export","version":1,"queues":[],"__proto__":{}}'), /disallowed property name/);
  assert.throws(() => parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [{ path: ['agents', 'constructor', 'model'], models: [{ id: 'prov/a' }] }],
  })), /invalid or disallowed path segment/);
  assert.throws(() => parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [{ path: ['agents', '__proto__', 'model'], models: [{ id: 'prov/a' }] }],
  })), /invalid or disallowed path segment/);

  // Path shape & segment rejections (note: legacy flat agent literally named 'agents' is valid per config.js)
  assert.doesNotThrow(() => parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [{ path: ['presets', 'p', 'agents', 'model'], models: [{ id: 'prov/a' }] }],
  })));
  assert.throws(() => parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [{ path: ['unknown', 'a', 'model'], models: [{ id: 'prov/a' }] }],
  })), /does not match a supported OMOS queue shape/);
  assert.throws(() => parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [{ path: ['agents', 'bad\nname', 'model'], models: [{ id: 'prov/a' }] }],
  })), /invalid or disallowed path segment/);

  // Duplicate exact paths rejected; distinct flat and structured paths in a mixed preset allowed
  assert.throws(() => parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [
      { path: ['agents', 'coder', 'model'], models: [{ id: 'prov/a' }] },
      { path: ['agents', 'coder', 'model'], models: [{ id: 'prov/b' }] },
    ],
  })), /repeats the queue path/);
  const mixedPaths = parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [
      { path: ['presets', 'default', 'coder', 'model'], models: [{ id: 'prov/a' }] },
      { path: ['presets', 'default', 'agents', 'coder', 'model'], models: [{ id: 'prov/b' }] },
    ],
  }));
  assert.equal(mixedPaths.queues.length, 2);

  // Model validation & placeholders with path-specific errors
  assert.throws(() => parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [{ path: ['agents', 'coder', 'model'], models: [] }],
  })), /1 to 50 model positions/);
  assert.throws(() => parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [{ path: ['agents', 'coder', 'model'], models: [{ id: 'prov/${SECRET}' }] }],
  })), /agents\.coder\.model.*position 1.*placeholders/);
  assert.throws(() => parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [{ path: ['agents', 'coder', 'model'], models: [{ id: 'prov/a', variant: '{env:VAR}' }] }],
  })), /agents\.coder\.model.*position 1.*placeholders/);
  assert.throws(() => parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [{ path: ['agents', 'coder', 'model'], models: [{ id: 'prov/a', extra: 1 }] }],
  })), /unexpected property "extra"/);
  assert.throws(() => parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [{ path: ['agents', 'coder', 'model'], models: [{ id: 'prov/a', variant: 123 }] }],
  })), /"variant" must be a string/);

  // Over 1000 queues rejected
  const tooMany = Array.from({ length: 1001 }, (_, i) => ({
    path: ['agents', `a${i}`, 'model'],
    models: [{ id: 'prov/a' }],
  }));
  assert.throws(() => parseQueueImport(JSON.stringify({ format: EXPORT_FORMAT, version: 1, queues: tooMany })), /1000-queue limit/);
});

test('planQueueImport handles exact match, flat/structured fallback, read-only, build skip, council build, Orchestrator slots, and limits', () => {
  const editor = makeEditor([
    makeGroup(['agents', 'coder', 'model'], [model('prov/old')]),
    makeGroup(['agents', 'same', 'model'], [model('prov/same')]),
    makeGroup(['agents', 'locked', 'model'], [model('prov/locked')], { readOnlyReason: 'Unsupported model shape.' }),
    makeGroup(['presets', 'structured', 'agents', 'reviewer', 'model'], [model('prov/rev-old')]),
    makeGroup(['presets', 'both', 'coder', 'model'], [model('prov/flat')]),
    makeGroup(['presets', 'both', 'agents', 'coder', 'model'], [model('prov/struct')]),
    makeGroup(['council', 'presets', 'panel', 'build', 'model'], [model('prov/council-old')]),
  ], [
    {
      preset: 'structured', agent: 'orchestrator',
      modelPath: ['presets', 'structured', 'agents', 'orchestrator', 'model'],
      existingGroupId: null, defaultVariant: '', canCreate: true, blockedReason: null,
    },
    {
      preset: 'blocked', agent: 'orchestrator',
      modelPath: null,
      existingGroupId: null, defaultVariant: '', canCreate: false, blockedReason: 'Preset inherits model from root.',
    },
  ]);

  // Make coder dirty locally to verify overwritesDirty tracking.
  replaceModels(editor, pathKey(['agents', 'coder', 'model']), [model('prov/dirty-local')]);

  const parsed = parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT,
    version: 1,
    queues: [
      { path: ['agents', 'build', 'model'], models: [{ id: 'prov/x' }] },
      { path: ['presets', 'flat-p', 'build', 'model'], models: [{ id: 'prov/x' }] },
      { path: ['presets', 'structured', 'agents', 'build', 'model'], models: [{ id: 'prov/x' }] },
      { path: ['council', 'presets', 'panel', 'build', 'model'], models: [{ id: 'prov/council-new' }] },
      { path: ['agents', 'coder', 'model'], models: [{ id: 'prov/imported-coder' }, { id: 'prov/fallback', variant: 'high' }] },
      { path: ['agents', 'same', 'model'], models: [{ id: 'prov/same' }] },
      { path: ['agents', 'locked', 'model'], models: [{ id: 'prov/try-locked' }] },
      // Flat import matching structured preset fallback
      { path: ['presets', 'structured', 'reviewer', 'model'], models: [{ id: 'prov/rev-new' }] },
      // Unmatched Orchestrator matching eligible primarySlot (flat path -> structured slot.modelPath)
      { path: ['presets', 'structured', 'orchestrator', 'model'], models: [{ id: 'prov/orch-1', variant: 'max' }] },
      // Unmatched Orchestrator on blocked preset
      { path: ['presets', 'blocked', 'orchestrator', 'model'], models: [{ id: 'prov/orch-blocked' }] },
      // Unmatched unknown queue
      { path: ['agents', 'nonexistent', 'model'], models: [{ id: 'prov/nope' }] },
    ],
  }));

  const plan = planQueueImport(editor, parsed);
  assert.equal(plan.revision, editor.revision);
  assert.equal(plan.baseHash, editor.baseHash);
  assert.equal(plan.generation, editor.target.generation);

  assert.equal(plan.updates.length, 3);
  assert.equal(plan.overwrittenDirtyCount, 1);
  assert.equal(plan.primaryCreations.length, 1);
  assert.equal(plan.unchanged.length, 1);
  assert.equal(plan.skipped.length, 6);
  assert.equal(plan.applicableCount, 4);

  // Verify build primaries skipped with exact message while council build is updated.
  const buildSkips = plan.skipped.filter(item => item.reason === BUILD_SKIP_REASON);
  assert.equal(buildSkips.length, 3);
  assert.ok(plan.updates.some(item => item.groupId === pathKey(['council', 'presets', 'panel', 'build', 'model'])));

  // Verify flat -> structured fallback matched the structured group.
  const revUpdate = plan.updates.find(item => item.groupId === pathKey(['presets', 'structured', 'agents', 'reviewer', 'model']));
  assert.ok(revUpdate);
  assert.deepEqual(revUpdate.models, [model('prov/rev-new')]);

  // Verify Orchestrator creation uses slot.modelPath.
  assert.deepEqual(plan.primaryCreations[0], {
    preset: 'structured',
    agent: 'orchestrator',
    path: ['presets', 'structured', 'agents', 'orchestrator', 'model'],
    label: 'preset structured · orchestrator',
    afterCount: 1,
    models: [model('prov/orch-1', 'max')],
  });

  // Verify blocked Orchestrator & absent queue reasons.
  assert.ok(plan.skipped.some(item => item.reason === 'Preset inherits model from root.'));
  assert.ok(plan.skipped.some(item => /no new queues or presets are created/.test(item.reason)));
});

test('planQueueImport enforces the 64-creation cap for staged Orchestrator overrides', () => {
  const slots = Array.from({ length: 65 }, (_, i) => ({
    preset: `p${i}`, agent: 'orchestrator',
    modelPath: ['presets', `p${i}`, 'orchestrator', 'model'],
    existingGroupId: null, defaultVariant: '', canCreate: true, blockedReason: null,
  }));
  const editor = makeEditor([], slots);
  const parsed = parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT,
    version: 1,
    queues: slots.map((slot, i) => ({ path: slot.modelPath, models: [{ id: `prov/m-${i}` }] })),
  }));
  const plan = planQueueImport(editor, parsed);
  assert.equal(plan.primaryCreations.length, 64);
  assert.equal(plan.skipped.length, 1);
  assert.match(plan.skipped[0].reason, /64 staged Orchestrator/);
});

test('applyQueueImport stages atomically with a single touch, updates staged queues, enforces fences, and rolls back on failure', () => {
  const editor = makeEditor([
    makeGroup(['agents', 'coder', 'model'], [model('prov/old')]),
  ], [
    {
      preset: 'quality', agent: 'orchestrator',
      modelPath: ['presets', 'quality', 'orchestrator', 'model'],
      existingGroupId: null, defaultVariant: '', canCreate: true, blockedReason: null,
    },
  ]);

  // Bind marketplace and stage one marketplace queue to ensure replaceModels keeps it synced.
  const view = {
    target: clone(editor.target),
    baseHash: editor.baseHash,
    masterEnabled: true,
    catalog: {
      state: 'ready', generation: 'cat-1', fingerprint: 'fp-1',
      packages: [{
        id: 'pkg-a', version: '1.0.0', agentName: 'specialist', digest: 'b'.repeat(64),
        modelSource: 'explicit', blockedReason: null,
      }],
    },
    presets: [{
      name: 'quality', editable: true, reason: null, selectionPresent: false, packageIds: [],
      agents: [{
        packageId: 'pkg-a', agentName: 'specialist', selected: false, canCreate: true,
        existingGroupId: null, blockedReason: null, defaultVariant: '',
        modelPath: ['presets', 'quality', 'specialist', 'model'],
      }],
    }],
  };
  assert.equal(bindMarketplaceView(editor, view), true);
  stageMarketplaceSelection(editor, 'quality', 'pkg-a', true);
  applyMarketplacePick(editor, beginMarketplacePick(editor, 'quality', 'pkg-a'), 'prov/mkt-initial');

  const revBefore = editor.revision;
  const parsed = parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT,
    version: 1,
    queues: [
      { path: ['agents', 'coder', 'model'], models: [{ id: 'prov/coder-new', variant: 'high' }] },
      { path: ['presets', 'quality', 'specialist', 'model'], models: [{ id: 'prov/mkt-updated' }] },
      { path: ['presets', 'quality', 'orchestrator', 'model'], models: [{ id: 'prov/orch-staged' }] },
    ],
  }));
  const plan = planQueueImport(editor, parsed);
  assert.equal(plan.applicableCount, 3);

  const outcome = applyQueueImport(editor, plan);
  assert.deepEqual(outcome, { updatedCount: 2, primaryCreatedCount: 1 });
  assert.equal(editor.revision, revBefore + 1);
  assert.equal(editor.draftVersion, 3);
  assert.equal(validateDraftChanges(editor), true);
  assert.deepEqual(editor.groups.find(g => g.id === pathKey(['agents', 'coder', 'model'])).models, [model('prov/coder-new', 'high')]);
  assert.deepEqual(editor.marketplace.edits[0].creations[0].models, [model('prov/mkt-updated')]);
  assert.deepEqual(editor.primaryCreations, [{ preset: 'quality', agent: 'orchestrator', models: [model('prov/orch-staged')] }]);

  // Verify draft and previewBody are valid and carry staged changes.
  const draft = makeDraft(editor, '00000000-0000-4000-8000-000000000001');
  assert.equal(draft.version, 3);
  assert.equal(draft.primaryCreations.length, 1);
  const body = previewBody({ ...draft, generation: editor.target.generation });
  assert.equal(body.primaryCreations.length, 1);

  // Fence rejection after revision changes
  assert.throws(() => applyQueueImport(editor, plan), /changed while previewing/);

  // Fence rejection during conflict / unknown
  const freshPlan = planQueueImport(editor, parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [{ path: ['agents', 'coder', 'model'], models: [{ id: 'prov/another' }] }],
  })));
  editor.conflict = { baseHash: 'c'.repeat(64) };
  assert.throws(() => applyQueueImport(editor, freshPlan), /conflict/);
  editor.conflict = null;

  // Atomic rollback if second operation in a forged plan fails
  const beforeRollback = clone(editor);
  const badPlan = {
    revision: editor.revision,
    baseHash: editor.baseHash,
    generation: editor.target.generation,
    updates: [
      { groupId: pathKey(['agents', 'coder', 'model']), label: 'agent · coder', models: [model('prov/should-rollback')] },
      { groupId: pathKey(['agents', 'missing', 'model']), label: 'agent · missing', models: [model('prov/fail')] },
    ],
    primaryCreations: [],
    unchanged: [],
    skipped: [],
    overwrittenDirtyCount: 1,
    applicableCount: 2,
  };
  assert.throws(() => applyQueueImport(editor, badPlan), /read-only/);
  assert.deepEqual(editor, beforeRollback);
});

test('applyQueueImport also keeps existing staged Orchestrator queue synced when updated', () => {
  const editor = makeEditor([], [{
    preset: 'quality', agent: 'orchestrator',
    modelPath: ['presets', 'quality', 'orchestrator', 'model'],
    existingGroupId: null, defaultVariant: '', canCreate: true, blockedReason: null,
  }]);
  applyPrimaryPick(editor, beginPrimaryPick(editor, 'quality', 'orchestrator'), 'prov/first');
  const parsed = parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [{ path: ['presets', 'quality', 'orchestrator', 'model'], models: [{ id: 'prov/second', variant: 'low' }] }],
  }));
  const plan = planQueueImport(editor, parsed);
  assert.equal(plan.updates.length, 1);
  assert.equal(plan.updates[0].overwritesDirty, true);
  assert.deepEqual(plan.updates[0].beforeModels, [model('prov/first')]);
  assert.equal(plan.primaryCreations.length, 0);
  applyQueueImport(editor, plan);
  assert.deepEqual(editor.primaryCreations, [{ preset: 'quality', agent: 'orchestrator', models: [model('prov/second', 'low')] }]);
});

test('parseQueueImport rejects pathological placeholder inputs quickly (ReDoS regression)', () => {
  const payloads = [
    JSON.stringify({ format: EXPORT_FORMAT, version: 1, queues: [{ path: ['agents', 'a', 'model'], models: [{ id: '${'.repeat(120_000) }] }] }),
    JSON.stringify({ format: EXPORT_FORMAT, version: 1, queues: [{ path: ['agents', 'a', 'model'], models: [{ id: '{env:'.repeat(45_000) }] }] }),
    JSON.stringify({ format: EXPORT_FORMAT, version: 1, queues: [{ path: ['agents', 'a', 'model'], models: [{ id: 'prov/ok', variant: '${'.repeat(120_000) }] }] }),
    JSON.stringify({ format: EXPORT_FORMAT, version: 1, queues: [{ path: ['agents', 'a', 'model'], models: [{ id: 'prov/ok', variant: '{env:'.repeat(45_000) }] }] }),
  ];
  for (const payload of payloads) {
    assert.ok(new TextEncoder().encode(payload).length <= MAX_IMPORT_BYTES);
    const start = performance.now();
    assert.throws(() => parseQueueImport(payload), /500-character limit/);
    const elapsed = performance.now() - start;
    assert.ok(elapsed < 500, `expected <500ms, took ${elapsed.toFixed(1)}ms`);
  }
});

test('parseQueueImport rejects deeply nested JSON cleanly without stack overflow and bounds error echoes', () => {
  const deep = '{"a":'.repeat(5000) + '{}' + '}'.repeat(5000);
  assert.throws(
    () => parseQueueImport(deep),
    error => {
      assert.equal(error instanceof RangeError, false);
      assert.match(error.message, /nesting exceeds/);
      return true;
    },
  );

  const hugeKey = 'k'.repeat(10_000);
  const withHugeKey = JSON.stringify({ format: EXPORT_FORMAT, version: 1, queues: [], [hugeKey]: true });
  assert.throws(
    () => parseQueueImport(withHugeKey),
    error => {
      assert.ok(error.message.length <= 200, `expected bounded error, got ${error.message.length} chars`);
      assert.ok(error.message.includes('…'));
      return true;
    },
  );
});

test('buildQueueExport round-trips real enumerateGroupsFromText including mixed preset and flat agent named agents', () => {
  const rawConfig = `{
    "presets": {
      "mixed": {
        "coder": { "model": "prov/flat-coder" },
        "agents": {
          "model": "prov/flat-named-agents",
          "coder": { "model": ["prov/struct-coder", { "id": "prov/struct-fallback", "variant": "high" }] }
        }
      }
    },
    "agents": {
      "build": { "model": "prov/native-shadow" },
      "reviewer": { "model": "prov/reviewer" }
    },
    "council": {
      "presets": {
        "panel": {
          "build": { "model": "prov/council-build" }
        }
      }
    }
  }`;
  const groups = enumerateGroupsFromText(rawConfig);
  const editor = makeEditor(groups);
  const exported = buildQueueExport(editor);
  assert.equal(exported.queueCount, 5);
  assert.deepEqual(exported.payload.queues.map(q => q.path), [
    ['presets', 'mixed', 'coder', 'model'],
    ['presets', 'mixed', 'agents', 'model'],
    ['presets', 'mixed', 'agents', 'coder', 'model'],
    ['agents', 'reviewer', 'model'],
    ['council', 'presets', 'panel', 'build', 'model'],
  ]);

  const parsed = parseQueueImport(exported.displayJson);
  assert.equal(parsed.queues.length, 5);
  const plan = planQueueImport(editor, parsed);
  assert.equal(plan.unchanged.length, 5);
  assert.equal(plan.updates.length, 0);
  assert.equal(plan.skipped.length, 0);

  // Non-round-trippable path omitted cleanly by buildQueueExport
  const weird = makeEditor([makeGroup(['custom', 'weird', 'model'], [model('prov/x')])]);
  const weirdExport = buildQueueExport(weird);
  assert.equal(weirdExport.queueCount, 0);
  assert.equal(weirdExport.omittedReadOnly.length, 1);
  assert.match(weirdExport.omittedReadOnly[0].reason, /portable export format/);
});

test('buildQueueExport switches displayJson to compact when pretty exceeds 256 KiB and flags exceedsImportLimit', () => {
  // ~780 queues with 4 positions each: prettyJson > 256 KiB, compactJson <= 256 KiB
  const compactableGroups = Array.from({ length: 780 }, (_, i) => makeGroup(
    ['agents', `q${String(i).padStart(4, '0')}`, 'model'],
    [
      model(`p/m-${i}-a`, 'high'),
      model(`p/m-${i}-b`, 'low'),
      model(`p/m-${i}-c`),
      model(`p/m-${i}-d`),
    ],
  ));
  const compactOut = buildQueueExport(makeEditor(compactableGroups));
  assert.ok(new TextEncoder().encode(compactOut.prettyJson).length > MAX_IMPORT_BYTES);
  assert.ok(new TextEncoder().encode(compactOut.compactJson).length <= MAX_IMPORT_BYTES);
  assert.equal(compactOut.displayMode, 'compact');
  assert.equal(compactOut.displayJson, compactOut.compactJson);
  assert.equal(compactOut.exceedsImportLimit, false);
  // Compact displayJson is directly importable!
  assert.equal(parseQueueImport(compactOut.displayJson).queues.length, 780);

  // > 1000 queues flags exceedsImportLimit
  const overCountGroups = Array.from({ length: 1001 }, (_, i) => makeGroup(
    ['agents', `a${i}`, 'model'],
    [model('p/m')],
  ));
  const overOut = buildQueueExport(makeEditor(overCountGroups));
  assert.equal(overOut.exceedsImportLimit, true);
});

test('planQueueImport and applyQueueImport enforce cumulative 1,000-change and 64,000-character preview limits and updatedAt-inclusive 64 KiB draft warning', () => {
  assert.equal(GUEST_REQUEST_BODY_MAX, 64000);
  // 1001 total queues: 1 already dirty locally, import changes the other 1000 -> 1001 total changes!
  const groups = Array.from({ length: 1001 }, (_, i) => makeGroup(
    ['agents', `q${i}`, 'model'],
    [model('p/orig')],
  ));
  const editor = makeEditor(groups);
  replaceModels(editor, groups[0].id, [model('p/local-dirty')]);

  const parsed1000 = parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT,
    version: 1,
    queues: groups.slice(1).map(g => ({ path: g.path, models: [{ id: 'p/imported' }] })),
  }));
  const overCountPlan = planQueueImport(editor, parsed1000);
  assert.equal(overCountPlan.applicableCount, 1000);
  assert.match(overCountPlan.transactionLimitReason, /1001 total changes.*1000-change/);
  assert.throws(() => applyQueueImport(editor, overCountPlan), /1000-change/);

  // Cumulative preview payload > 64,000 chars with <= 1,000 queues
  const heavyGroups = Array.from({ length: 120 }, (_, i) => makeGroup(
    ['agents', `heavy-${String(i).padStart(3, '0')}`, 'model'],
    [model(`provider-existing/model-${String(i).padStart(3, '0')}`)],
  ));
  const heavyEditor = makeEditor(heavyGroups);
  const longModel = id => model(`provider/${id}-${'x'.repeat(280)}`, 'high');
  for (let i = 0; i < 60; i += 1) {
    replaceModels(heavyEditor, heavyGroups[i].id, [longModel(`a${i}`), longModel(`b${i}`)]);
  }
  const heavyImport = parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT,
    version: 1,
    queues: heavyGroups.slice(60).map((g, i) => ({
      path: g.path,
      models: [longModel(`c${i}`), longModel(`d${i}`)],
    })),
  }));
  const overCharsPlan = planQueueImport(heavyEditor, heavyImport);
  assert.match(overCharsPlan.transactionLimitReason, /host request size limit.*64,000 characters \/ 80 KiB/);
  assert.throws(() => applyQueueImport(heavyEditor, overCharsPlan), /host request size limit/);

  // Multibyte CJK regression: inner previewJson.length < 64,000 while outer host proxy envelope > 80 KiB UTF-8
  assert.equal(HOST_PROXY_BODY_MAX, 80 * 1024);
  const cjkGroups = Array.from({ length: 62 }, (_, i) => makeGroup(
    ['agents', `cjk-${String(i).padStart(2, '0')}`, 'model'],
    [model('p/orig')],
  ));
  const cjkEditor = makeEditor(cjkGroups);
  const cjkVariant = '漢'.repeat(470);
  const cjkImport = parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT,
    version: 1,
    queues: cjkGroups.map(g => ({ path: g.path, models: [{ id: 'p/cjk-model', variant: cjkVariant }] })),
  }));
  const cjkPlan = planQueueImport(cjkEditor, cjkImport);
  // Confirm the inner preview string is < 64,000 chars while outer proxy envelope exceeds 80 KiB UTF-8.
  const cjkPreviewJson = JSON.stringify({
    baseHash: cjkEditor.baseHash,
    generation: cjkEditor.target.generation,
    changes: cjkGroups.map(g => ({ path: g.path, models: [{ id: 'p/cjk-model', variant: cjkVariant }] })),
  });
  assert.ok(cjkPreviewJson.length < GUEST_REQUEST_BODY_MAX, `expected inner < 64000, got ${cjkPreviewJson.length}`);
  assert.ok(
    new TextEncoder().encode(JSON.stringify({ method: 'POST', path: '/preview', body: cjkPreviewJson })).length > HOST_PROXY_BODY_MAX,
  );
  assert.match(cjkPlan.transactionLimitReason, /host request size limit.*80 KiB/);
  assert.throws(() => applyQueueImport(cjkEditor, cjkPlan), /host request size limit/);

  // Draft storage > 64,000 chars / 64 KiB (with server updatedAt) while preview stays <= 64,000 chars
  const mediumGroups = Array.from({ length: 185 }, (_, i) => makeGroup(
    ['agents', `draft-agent-${String(i).padStart(3, '0')}`, 'model'],
    [
      model(`provider-long-name/original-primary-model-${String(i).padStart(3, '0')}`, 'medium'),
      model(`provider-long-name/original-fallback-model-${String(i).padStart(3, '0')}`, 'low'),
    ],
  ));
  const draftEditor = makeEditor(mediumGroups);
  const parsedDraftHeavy = parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT,
    version: 1,
    queues: mediumGroups.map((g, i) => ({
      path: g.path,
      models: [
        { id: `provider-long-name/updated-primary-model-${String(i).padStart(3, '0')}`, variant: 'high' },
        { id: `provider-long-name/updated-fallback-model-${String(i).padStart(3, '0')}`, variant: 'low' },
      ],
    })),
  }));
  const draftPlan = planQueueImport(draftEditor, parsedDraftHeavy);
  assert.equal(draftPlan.transactionLimitReason, null);
  assert.equal(draftPlan.exceedsDraftStorageLimit, true);
  const stagedCopy = clone(draftEditor);
  applyQueueImport(stagedCopy, draftPlan);
  const stagedPreviewLen = JSON.stringify(previewBody({
    ...makeDraft(stagedCopy, '00000000-0000-4000-8000-000000000000'),
    generation: stagedCopy.target.generation,
  })).length;
  const stagedDraftJson = JSON.stringify({
    ...makeDraft(stagedCopy, '00000000-0000-4000-8000-000000000000'),
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  assert.ok(stagedPreviewLen <= GUEST_REQUEST_BODY_MAX, `expected preview <= 64000, got ${stagedPreviewLen}`);
  assert.ok(new TextEncoder().encode(stagedDraftJson).length > MAX_DRAFT_BYTES || stagedDraftJson.length > GUEST_REQUEST_BODY_MAX);

  // Exact updatedAt-inclusive boundary: draft without updatedAt <= 64,000 chars, with updatedAt > 64,000 chars
  const boundaryGroups = Array.from({ length: 94 }, (_, i) => makeGroup(
    ['agents', `b-${String(i).padStart(3, '0')}`, 'model'],
    [model(`provider/orig-${String(i).padStart(3, '0')}-${'o'.repeat(252)}`)],
  ));
  const boundaryEditor = makeEditor(boundaryGroups);
  const makeBoundaryImport = padLen => parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT,
    version: 1,
    queues: boundaryGroups.map((g, i) => ({
      path: g.path,
      models: [{ id: `provider/new-${String(i).padStart(3, '0')}-${'n'.repeat(i === 0 ? padLen : 252)}` }],
    })),
  }));
  const probeCopy = clone(boundaryEditor);
  applyQueueImport(probeCopy, planQueueImport(boundaryEditor, makeBoundaryImport(252)));
  const baseDraftLen = JSON.stringify(makeDraft(probeCopy, '00000000-0000-4000-8000-000000000000')).length;
  // Adjust queue 0's model id so baseDraftLen sits 10 chars below 64,000 (crossing 64,000 only with updatedAt's ~38 chars)
  const delta = (GUEST_REQUEST_BODY_MAX - 10) - baseDraftLen;
  const exactPad = 252 + delta;
  assert.ok(exactPad > 0 && exactPad <= 450, `expected valid exactPad, got ${exactPad}`);
  const boundaryPlan = planQueueImport(boundaryEditor, makeBoundaryImport(exactPad));
  const boundaryCopy = clone(boundaryEditor);
  applyQueueImport(boundaryCopy, boundaryPlan);
  const withoutUpdatedAt = JSON.stringify(makeDraft(boundaryCopy, '00000000-0000-4000-8000-000000000000')).length;
  assert.ok(withoutUpdatedAt <= GUEST_REQUEST_BODY_MAX, `expected <=64000 without updatedAt, got ${withoutUpdatedAt}`);
  assert.equal(boundaryPlan.transactionLimitReason, null);
  assert.equal(boundaryPlan.exceedsDraftStorageLimit, true);

  // Independent baseHash and generation fence rejections
  const simpleEditor = makeEditor([makeGroup(['agents', 'coder', 'model'], [model('p/old')])]);
  const simplePlan = planQueueImport(simpleEditor, parseQueueImport(JSON.stringify({
    format: EXPORT_FORMAT, version: 1,
    queues: [{ path: ['agents', 'coder', 'model'], models: [{ id: 'p/new' }] }],
  })));
  const badHashEditor = clone(simpleEditor);
  badHashEditor.baseHash = 'f'.repeat(64);
  assert.throws(() => applyQueueImport(badHashEditor, simplePlan), /changed while previewing/);

  const badGenEditor = clone(simpleEditor);
  badGenEditor.target.generation = 'gen-2';
  assert.throws(() => applyQueueImport(badGenEditor, simplePlan), /changed while previewing/);
});

test('planQueueImport reserves exact path matches before layout fallbacks regardless of input order', () => {
  const editor = makeEditor([
    makeGroup(['presets', 'structured', 'agents', 'coder', 'model'], [model('prov/old')]),
  ], [
    {
      preset: 'structured', agent: 'orchestrator',
      modelPath: ['presets', 'structured', 'agents', 'orchestrator', 'model'],
      existingGroupId: null, defaultVariant: '', canCreate: true, blockedReason: null,
    },
  ]);

  const flatCoder = { path: ['presets', 'structured', 'coder', 'model'], models: [{ id: 'prov/from-flat' }] };
  const structCoder = { path: ['presets', 'structured', 'agents', 'coder', 'model'], models: [{ id: 'prov/from-structured' }] };
  const flatOrch = { path: ['presets', 'structured', 'orchestrator', 'model'], models: [{ id: 'prov/orch-flat' }] };
  const structOrch = { path: ['presets', 'structured', 'agents', 'orchestrator', 'model'], models: [{ id: 'prov/orch-structured' }] };

  for (const queues of [
    [flatCoder, structCoder, flatOrch, structOrch],
    [structCoder, flatCoder, structOrch, flatOrch],
  ]) {
    const plan = planQueueImport(editor, parseQueueImport(JSON.stringify({
      format: EXPORT_FORMAT, version: 1, queues,
    })));
    assert.equal(plan.updates.length, 1);
    assert.deepEqual(plan.updates[0].models, [model('prov/from-structured')]);
    assert.equal(plan.primaryCreations.length, 1);
    assert.deepEqual(plan.primaryCreations[0].models, [model('prov/orch-structured')]);
    assert.equal(plan.skipped.length, 2);
    assert.ok(plan.skipped.every(item => /exact path/.test(item.reason)));
  }
});
