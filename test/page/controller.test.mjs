import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRequestFence, createOperations, createDraftController, discardEdits, changeSettings,
  beginModelPick, applyModelPick, handlePickerKey, queueActions, createDialogFocus,
  reloadDisposition, closeDisposition, pageDirtyState, importPreviewDirtyReason, PAGE_DIRTY_REASON_MAX, reopenDraftNotice, confirmPasteWithFeedback,
  completeDialogAction,
  canUseHostModelPicker, toGuestModelRef, fromGuestModelRef, runHostModelPick,
  shouldPollCatalog, catalogPollDelayMs, shouldHandleCatalogEvent,
  createCatalogRequestRunner, CATALOG_FALLBACK_POLL_MS, CATALOG_PUSH_WATCHDOG_MS,
  normalizeHostLocale, formatLocaleTimestamp, parsePageHostSettings,
  hostSettingsReloadDisposition, createHostSettingsCoordinator, shouldDirectHostModelPick,
} from '../../src/page/controller.js';
import {
  clone, pathKey, createEditor, replaceModels, snapshot, canDiscardSnapshot,
  copyQueue, requestPaste, reconciliationKind, dirtyGroups,
  acknowledgeSave, beginPrimaryPick, applyPrimaryPick, discardPrimaryCreation,
} from '../../src/page/editor-state.js';

const positions = (id = 'fixture/model', variant = '') => [{ id, variant }];
function fixture() {
  const queue = name => {
    const path = ['agents', name, 'model'];
    return { id: pathKey(path), path, name, label: name, section: 'Agents', kind: 'agent',
      defaultVariant: 'medium', models: positions(), readOnlyReason: null };
  };
  return createEditor({ target: { path: '/isolated/omos.jsonc', logicalPath: '/isolated/omos.jsonc', generation: 'generation-a' },
    baseHash: 'a'.repeat(64), groups: [queue('builder'), queue('reviewer')] });
}
const changed = editor => replaceModels(editor, editor.groups[0].id, positions('fixture/edited'));
function deferred() {
  let resolve; let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function clock() {
  let next = 0;
  const callbacks = new Map();
  return {
    setTimer(fn) { const id = ++next; callbacks.set(id, fn); return id; },
    clearTimer(id) { callbacks.delete(id); },
    fire() { const pending = [...callbacks.values()]; callbacks.clear(); pending.forEach(fn => fn()); },
    get size() { return callbacks.size; },
  };
}
function draftsFor(editor, request = async () => ({})) {
  const calls = []; const statuses = []; const timer = clock();
  let current = editor;
  const drafts = createDraftController({
    request: async (path, body, method) => { calls.push({ path, body: body && clone(body), method }); return request(path, body, method); },
    getState: () => current, getId: () => 'frame-a', onStatus: (...args) => statuses.push(args),
    setTimer: timer.setTimer, clearTimer: timer.clearTimer,
  });
  return { drafts, calls, statuses, timer, setState: next => { current = next; } };
}
const settings = { configFile: '/isolated/missing.jsonc', opencodeBin: 'opencode', modelCwd: '/isolated', opencodeConfigDir: '' };
const settingsResult = () => ({ settings: clone(settings), generation: 'generation-b' });
function key(name, extra = {}) {
  return { key: name, defaultPrevented: false, isComposing: false, preventDefault() { this.defaultPrevented = true; }, ...extra };
}

test('Add stages its picker without a blank row, draft write, or cancel mutation', async () => {
  const editor = fixture(); changed(editor);
  const { drafts, calls } = draftsFor(editor);
  await drafts.persist();
  const before = clone(editor); const saved = clone(calls[0].body);
  let picker = beginModelPick(editor, editor.groups[0].id, 1, true);
  assert.ok(picker); assert.deepEqual(editor, before);
  picker = null; // Closing the actual picker only drops this staged descriptor.
  assert.equal(picker, null); assert.deepEqual(editor, before);
  assert.deepEqual(calls[0].body, saved); assert.equal(calls.length, 1);
  picker = beginModelPick(editor, editor.groups[0].id, 1, true);
  assert.equal(applyModelPick(editor, picker, 'fixture/new'), true);
  assert.deepEqual(editor.groups[0].models, [...positions('fixture/edited'), ...positions('fixture/new')]);
  await drafts.persist();
  assert.equal(calls[1].body.changes[0].models.length, 2);
  assert.ok(calls[1].body.changes[0].models.every(model => model.id));
});

test('staged model choices enforce current revision, index, read-only and 50-position bounds', () => {
  const editor = fixture(); const group = editor.groups[0];
  assert.equal(beginModelPick(editor, group.id, -1), null);
  const pending = beginModelPick(editor, group.id, 1, true);
  changed(editor);
  assert.equal(applyModelPick(editor, pending, 'fixture/new'), false);
  assert.equal(applyModelPick(editor, beginModelPick(editor, group.id, 1, true), ''), false);
  group.readOnlyReason = 'Unsupported value';
  assert.equal(beginModelPick(editor, group.id, 1, true), null);
  group.readOnlyReason = null;
  group.models = Array.from({ length: 50 }, () => positions()[0]);
  assert.equal(beginModelPick(editor, group.id, 50, true), null);
});

test('invalid or incomplete local state never overwrites a previously valid stored draft', async () => {
  const editor = fixture(); changed(editor);
  const { drafts, calls, statuses } = draftsFor(editor);
  assert.equal(await drafts.persist(), true);
  const stored = clone(calls[0].body);
  replaceModels(editor, editor.groups[0].id, positions(''));
  assert.equal(await drafts.persist(), false);
  assert.equal(calls.length, 1); assert.deepEqual(calls[0].body, stored);
  assert.match(statuses.at(-1)[0], /earlier stored draft is unchanged/);
  replaceModels(editor, editor.groups[0].id, positions('fixture/valid', 'x'.repeat(501)));
  assert.equal(await drafts.persist(), false); assert.equal(calls.length, 1);
});

test('clean frames do not DELETE drafts that were never stored', async () => {
  const { drafts, calls } = draftsFor(fixture());
  await drafts.persist(); await drafts.remove();
  assert.deepEqual(calls, []);
});

test('target request fencing suppresses stale config/draft failures and finalizers', async () => {
  const requests = createRequestFence();
  const config = deferred(); const stored = deferred(); const old = requests.begin();
  const effects = { target: 'old', conflict: null, notice: '', finished: 0 };
  const configRead = requests.run(old, () => config.promise, {
    success: value => { effects.target = value; }, failure: error => { effects.conflict = error.message; },
    finished: () => { effects.finished += 1; },
  });
  const draftsRead = requests.run(old, () => stored.promise, { failure: error => { effects.notice = error.message; } });
  const fresh = requests.begin();
  await requests.run(fresh, async () => 'new-target', { success: value => { effects.target = value; } });
  config.reject(new Error('old unreadable file')); stored.reject(new Error('old draft failure'));
  await Promise.all([configRead, draftsRead]);
  assert.deepEqual(effects, { target: 'new-target', conflict: null, notice: '', finished: 0 });
});

test('late successful reads from a previous settings generation cannot publish either', async () => {
  const requests = createRequestFence(); const result = deferred(); let published = false;
  const read = requests.run(requests.begin(), () => result.promise, { success: () => { published = true; } });
  requests.invalidate(); result.resolve({ stale: true }); await read;
  assert.equal(published, false);
});

test('explicit discard cancels debounce without POSTing a draft just to delete it', async () => {
  const editor = fixture(); changed(editor); const saved = snapshot(editor);
  const { drafts, calls, timer } = draftsFor(editor);
  drafts.schedule(); assert.equal(timer.size, 1);
  const operationNames = []; const operations = createOperations(name => operationNames.push(name));
  const result = discardEdits({ drafts, operations, stillCurrent: () => canDiscardSnapshot(editor, saved),
    apply: () => replaceModels(editor, editor.groups[0].id, editor.groups[0].original) });
  assert.equal(operations.name, 'discard'); assert.equal(timer.size, 0);
  assert.equal(await result, true); assert.equal(dirtyGroups(editor).length, 0);
  assert.deepEqual(calls, []); assert.deepEqual(operationNames, ['discard', '']);
});

test('discard drains an inflight draft before deleting it and never races a new POST', async () => {
  const editor = fixture(); changed(editor); const saved = snapshot(editor);
  const pending = deferred();
  const { drafts, calls } = draftsFor(editor, async path => path === '/drafts' ? pending.promise : {});
  const write = drafts.persist(); await Promise.resolve();
  const operations = createOperations(); let applied = false;
  const discard = discardEdits({ drafts, operations, stillCurrent: () => canDiscardSnapshot(editor, saved),
    apply() { applied = true; replaceModels(editor, editor.groups[0].id, editor.groups[0].original); } });
  assert.equal(operations.name, 'discard'); assert.equal(applied, false);
  pending.resolve({}); await write; await discard;
  assert.equal(applied, true);
  assert.deepEqual(calls.map(call => [call.path, call.method]), [['/drafts', undefined], ['/drafts/frame-a', 'DELETE']]);
  assert.equal(drafts.hasStored('frame-a'), false);
});

test('a later revision prevents a delayed discard and remains scheduled for storage', async () => {
  const editor = fixture(); changed(editor); const saved = snapshot(editor); const pending = deferred();
  const { drafts, timer } = draftsFor(editor, () => pending.promise);
  const write = drafts.persist(); await Promise.resolve();
  let applied = false;
  const discard = discardEdits({ drafts, operations: createOperations(), stillCurrent: () => canDiscardSnapshot(editor, saved), apply: () => { applied = true; } });
  replaceModels(editor, editor.groups[0].id, positions('fixture/newer'));
  pending.resolve({}); await write;
  assert.equal(await discard, false); assert.equal(applied, false); assert.equal(timer.size, 1);
  assert.equal(editor.groups[0].models[0].id, 'fixture/newer');
});

test('new edits during draft deletion prevent a destructive reload afterward', async () => {
  const editor = fixture(); changed(editor); const saved = snapshot(editor);
  const deleting = deferred(); const deleteStarted = deferred();
  const { drafts, timer } = draftsFor(editor, async (path, body, method) => {
    if (method === 'DELETE') { deleteStarted.resolve(); return deleting.promise; }
    return {};
  });
  await drafts.persist(); let afterDiscard; let reloaded = false;
  const discard = discardEdits({ drafts, operations: createOperations(), stillCurrent: () => canDiscardSnapshot(editor, saved),
    apply() { replaceModels(editor, editor.groups[0].id, editor.groups[0].original); afterDiscard = snapshot(editor); },
    afterIsCurrent: () => canDiscardSnapshot(editor, afterDiscard), after: () => { reloaded = true; },
  });
  await deleteStarted.promise;
  replaceModels(editor, editor.groups[0].id, positions('fixture/newer'));
  deleting.resolve({});
  assert.equal(await discard, false); assert.equal(reloaded, false); assert.equal(timer.size, 1);
  assert.equal(editor.groups[0].models[0].id, 'fixture/newer');
});

test('settings invalidate pending loads/catalog before posting and discard without a draft POST', async () => {
  const editor = fixture(); changed(editor);
  const { drafts, calls, timer } = draftsFor(editor); drafts.schedule();
  const requests = createRequestFence(); const old = requests.begin();
  const operations = createOperations(); let catalogInvalidated = false; let applied = false;
  const transition = changeSettings({ drafts, operations, requests, values: settings,
    invalidateCatalog: () => { catalogInvalidated = true; },
    async post(values) {
      assert.deepEqual(values, settings); assert.equal(requests.current(old), false);
      assert.equal(catalogInvalidated, true); assert.equal(timer.size, 0);
      return settingsResult();
    },
    apply: () => { applied = true; },
  });
  assert.equal(operations.name, 'settings');
  await transition; assert.equal(applied, true); assert.deepEqual(calls, []);
});

test('draft storage failure cannot deadlock explicit settings discard', async () => {
  const editor = fixture(); changed(editor);
  const { drafts, calls } = draftsFor(editor, async () => { throw new Error('storage full'); });
  assert.equal(await drafts.persist(), false);
  let settingsPosted = false;
  await changeSettings({ drafts, operations: createOperations(), requests: createRequestFence(), values: settings,
    invalidateCatalog() {}, post: async () => { settingsPosted = true; return settingsResult(); }, apply() {},
  });
  assert.equal(settingsPosted, true); assert.equal(calls.length, 1);
});

test('an old transition finalizer cannot finish a newer load operation', async () => {
  const operations = createOperations();
  const { drafts } = draftsFor(fixture());
  let newer;
  await changeSettings({ drafts, operations, requests: createRequestFence(), values: settings,
    invalidateCatalog() {}, post: async () => settingsResult(), apply() { newer = operations.begin('load'); },
  });
  assert.equal(operations.name, 'load'); assert.equal(operations.owns(newer), true);
  operations.finish(newer); assert.equal(operations.name, '');
});

test('unknown outcome stays blocked until acknowledged settings rotation and keeps its stored draft', async () => {
  const editor = fixture(); changed(editor); editor.unknown = { token: 'old-save' };
  const { drafts, calls } = draftsFor(editor); await drafts.persist();
  const posted = deferred(); const operations = createOperations();
  const transition = changeSettings({ drafts, operations, requests: createRequestFence(), values: settings,
    preserveDraft: true, expectedGeneration: editor.target.generation, invalidateCatalog() {},
    post: () => posted.promise, apply() { editor.unknown = null; },
  });
  assert.equal(reloadDisposition(editor, ''), 'unknown');
  await Promise.resolve(); assert.ok(editor.unknown);
  posted.resolve(settingsResult()); await transition;
  assert.equal(editor.unknown, null); assert.equal(drafts.hasStored('frame-a'), true);
  assert.equal(calls.some(call => call.method === 'DELETE'), false);
});

test('failed or unverified settings rotation never clears an unknown outcome', async () => {
  const editor = fixture(); changed(editor); editor.unknown = { token: 'old-save' };
  const { drafts } = draftsFor(editor, async () => { throw new Error('draft store unavailable'); });
  let preserved;
  await assert.rejects(changeSettings({ drafts, operations: createOperations(), requests: createRequestFence(), values: settings,
    preserveDraft: true, expectedGeneration: 'generation-a', invalidateCatalog() {},
    post: async () => ({ settings, generation: 'generation-a' }), apply() { editor.unknown = null; },
  }), /generation change could not be verified/);
  assert.ok(editor.unknown);
  await changeSettings({ drafts, operations: createOperations(), requests: createRequestFence(), values: settings,
    preserveDraft: true, expectedGeneration: 'generation-a', invalidateCatalog() {}, post: async () => settingsResult(),
    apply(result, status) { preserved = status.preserved; },
  });
  assert.equal(preserved, false); // The caller must display the storage warning; rotation still works.
});

test('unknown recovery with a now-clean editor retains an earlier stored recovery draft', async () => {
  const editor = fixture(); changed(editor); const { drafts, calls } = draftsFor(editor); await drafts.persist();
  replaceModels(editor, editor.groups[0].id, editor.groups[0].original); editor.unknown = {};
  await changeSettings({ drafts, operations: createOperations(), requests: createRequestFence(), values: settings,
    preserveDraft: true, invalidateCatalog() {}, post: async () => settingsResult(), apply() {},
  });
  assert.equal(calls.length, 1); assert.equal(drafts.hasStored('frame-a'), true);
});

test('picker honors SDK-consumed Escape and closes on the next Escape from input, list or header', () => {
  let closes = 0;
  const options = { fromSearch: true, query: '', ids: [], navigate: () => false, pick() {}, close: () => { closes += 1; } };
  assert.equal(handlePickerKey(key('Escape', { defaultPrevented: true }), options), false);
  assert.equal(closes, 0);
  assert.equal(handlePickerKey(key('Escape'), options), true);
  handlePickerKey(key('Escape'), { ...options, fromSearch: false }); // list or header
  assert.equal(closes, 2);
});

test('Enter in search picks the exact/current or first match without a synthetic ArrowDown', () => {
  const picked = []; let navigations = 0;
  const options = { fromSearch: true, query: '', ids: ['fixture/current', 'fixture/second'],
    navigate: () => { navigations += 1; return true; }, pick: id => picked.push(id), close() {} };
  handlePickerKey(key('Enter'), options);
  handlePickerKey(key('Enter'), { ...options, query: 'fixture/second' });
  handlePickerKey(key('Enter'), { ...options, query: 'other/explicit', ids: [] });
  handlePickerKey(key('Enter'), { ...options, query: 'invalid id', ids: [] });
  assert.deepEqual(picked, ['fixture/current', 'fixture/second', 'other/explicit']); assert.equal(navigations, 0);
});

test('picker navigation forwards arrow/Ctrl+N/P to the SDK and leaves IME entry alone', () => {
  const forwarded = [];
  const options = { fromSearch: true, query: '', ids: [], navigate: event => { forwarded.push([event.key, event.ctrlKey]); return true; }, pick() {}, close() {} };
  for (const event of [key('ArrowDown'), key('ArrowUp'), key('n', { ctrlKey: true }), key('p', { ctrlKey: true })]) handlePickerKey(event, options);
  handlePickerKey(key('Enter', { isComposing: true }), options);
  handlePickerKey(key('Escape', { isComposing: true }), options);
  assert.deepEqual(forwarded, [['ArrowDown', undefined], ['ArrowUp', undefined], ['n', true], ['p', true]]);
});

test('per-queue actions exclude Reload and track paste readiness, variant edits, save acknowledgments and unknown outcomes', () => {
  const editor = fixture(); const group = editor.groups[0];
  const item = id => queueActions(editor, group, '').find(item => item.id === id);
  assert.deepEqual(queueActions(editor, group, '').map(item => item.id), ['copy', 'paste', 'reset']);
  assert.equal(item('paste').disabled, true);
  copyQueue(editor, editor.groups[1].id);
  assert.equal(item('paste').disabled, false);
  assert.equal(item('reset').disabled, true);
  replaceModels(editor, group.id, positions('fixture/model', 'custom'));
  assert.equal(item('reset').disabled, false);
  acknowledgeSave(editor, { saved: snapshot(editor) }, { baseHash: 'b'.repeat(64) });
  assert.equal(item('reset').disabled, true);
  changed(editor);
  editor.unknown = {};
  assert.equal(item('reset').disabled, true);
  editor.unknown = null;
  assert.equal(item('reset').disabled, false);
  assert.equal(queueActions(editor, group, 'settings').find(item => item.id === 'copy').disabled, true);
});

test('v3 draft writes include a staged primary override, and its reset preserves all other edits', async () => {
  const editor = fixture(); changed(editor);
  editor.primarySlots = [{ preset: 'quality', agent: 'orchestrator', modelPath: ['presets', 'quality', 'orchestrator', 'model'],
    existingGroupId: null, defaultVariant: '', canCreate: true, blockedReason: null }];
  const staged = applyPrimaryPick(editor, beginPrimaryPick(editor, 'quality', 'orchestrator'), 'fixture/first');
  assert.equal(reloadDisposition(editor, ''), 'confirm');
  assert.equal(queueActions(editor, staged, '').find(item => item.id === 'reset').label, 'Reset staged queue');
  const { drafts, calls } = draftsFor(editor);
  assert.equal(await drafts.persist(), true);
  assert.equal(calls[0].body.version, 3);
  assert.deepEqual(calls[0].body.primaryCreations, [{ preset: 'quality', agent: 'orchestrator', models: positions('fixture/first') }]);
  const saved = snapshot(editor);
  assert.equal(await discardEdits({ drafts, operations: createOperations(), stillCurrent: () => canDiscardSnapshot(editor, saved),
    apply: () => discardPrimaryCreation(editor, staged.id) }), true);
  assert.equal(calls[1].body.version, 3);
  assert.deepEqual(calls[1].body.primaryCreations, []);
  assert.deepEqual(calls[1].body.changes, calls[0].body.changes);
});

test('malformed reconciliation snapshots remain unknown without throwing', () => {
  const submitted = { saved: { generation: 'generation-a', targetPath: '/isolated/omos.jsonc', baseHash: 'a' }, result: { afterHash: 'b' } };
  for (const value of [null, {}, { target: null }, { target: {} }, { target: { path: '/isolated/omos.jsonc', generation: 'generation-a' } }]) {
    assert.equal(reconciliationKind(submitted, value), 'unknown');
  }
});

test('dirty retries require confirmation and raw reload remains blocked for unknown outcomes', () => {
  const editor = fixture(); assert.equal(reloadDisposition(editor, ''), 'load');
  changed(editor); assert.equal(reloadDisposition(editor, ''), 'confirm');
  editor.unknown = {}; assert.equal(reloadDisposition(editor, ''), 'unknown');
  assert.equal(reloadDisposition(editor, 'settings'), 'busy');
});

test('nested dialog views retain the original page focus and stale paste reports a visible reason', () => {
  const root = { id: 'drafts-button' }; let active = root; let restored;
  const focus = createDialogFocus(() => active, value => { restored = value; });
  focus.capture(false); active = { id: 'inspect-button' }; focus.capture(true);
  active = { id: 'back-button' }; focus.capture(true); focus.restore();
  assert.equal(restored, root);
  const editor = fixture(); copyQueue(editor, editor.groups[0].id); requestPaste(editor, editor.groups[1].id); changed(editor);
  let feedback = '';
  assert.equal(confirmPasteWithFeedback(editor, message => { feedback = message; }), false);
  assert.match(feedback, /Nothing was pasted/);
});

test('an async discard completion cannot steal focus ownership from a newer settings dialog', () => {
  const oldOrigin = { id: 'reload-file' }; const newerOrigin = { id: 'settings' }; let restored;
  const focus = createDialogFocus(() => newerOrigin, value => { restored = value; });
  focus.capture(false);
  completeDialogAction(focus, { origin: oldOrigin, closedEpoch: 2, currentEpoch: 3, isOpen: true, reopensDialog: false });
  assert.equal(focus.origin, newerOrigin); assert.equal(restored, undefined);
  completeDialogAction(focus, { origin: oldOrigin, closedEpoch: 2, currentEpoch: 3, isOpen: true, reopensDialog: true });
  assert.equal(focus.origin, oldOrigin);
});

test('closeDisposition gates unsaved edits, stored leftover drafts, unknown outcomes, and every active operation', () => {
  const editor = fixture();
  assert.equal(closeDisposition(null, ''), 'close');
  assert.equal(closeDisposition(editor, ''), 'close');
  assert.equal(closeDisposition(editor, '', { hasStoredDraft: true }), 'confirm');
  for (const activeOp of ['load', 'preview', 'discard', 'reconcile', 'commit', 'settings', 'draft-delete']) {
    assert.equal(closeDisposition(editor, activeOp), 'busy', `expected busy for ${activeOp}`);
  }
  changed(editor);
  assert.equal(closeDisposition(editor, ''), 'confirm');
  assert.equal(closeDisposition(editor, 'preview'), 'busy');
  assert.equal(closeDisposition(editor, 'commit'), 'busy');
  editor.pendingCommit = { saved: snapshot(editor) };
  assert.equal(closeDisposition(editor, ''), 'unknown');
  editor.pendingCommit = null;
  editor.unknown = { saved: snapshot(editor) };
  assert.equal(closeDisposition(editor, ''), 'unknown');
  assert.equal(closeDisposition(editor, 'settings'), 'busy');
});

test('ambiguous draft POST still tracks stored state for DELETE, and 404/DRAFT_NOT_FOUND confirms deletion', async () => {
  const editor = fixture(); changed(editor);
  let mode = 'post-timeout';
  const { drafts, calls } = draftsFor(editor, async (path, body, method) => {
    if (mode === 'post-timeout') throw new Error('timed out');
    if (mode === 'delete-500' && method === 'DELETE') { const e = new Error('boom'); e.status = 500; throw e; }
    if (mode === 'delete-404' && method === 'DELETE') { const e = new Error('missing'); e.status = 404; throw e; }
    if (mode === 'delete-code' && method === 'DELETE') { const e = new Error('missing'); e.code = 'DRAFT_NOT_FOUND'; throw e; }
    return {};
  });

  // Failed POST still marks stored so subsequent DELETE will clean up if server wrote it.
  assert.equal(await drafts.persist(), false);
  assert.equal(drafts.hasStored('frame-a'), true);

  // Failed 500 DELETE keeps stored = true so retry stays available.
  mode = 'delete-500';
  assert.equal(await drafts.remove('frame-a'), false);
  assert.equal(drafts.hasStored('frame-a'), true);

  // 404 DELETE confirms absence and clears stored.
  mode = 'delete-404';
  assert.equal(await drafts.remove('frame-a'), true);
  assert.equal(drafts.hasStored('frame-a'), false);

  // DRAFT_NOT_FOUND code also confirms absence.
  mode = 'post-timeout';
  assert.equal(await drafts.persist(), false);
  assert.equal(drafts.hasStored('frame-a'), true);
  mode = 'delete-code';
  assert.equal(await drafts.remove('frame-a'), true);
  assert.equal(drafts.hasStored('frame-a'), false);

  assert.deepEqual(calls.map(c => c.method || 'POST'), ['POST', 'DELETE', 'DELETE', 'POST', 'DELETE']);
});

test('reopenDraftNotice distinguishes available, marketplace-pending, inspect-only, and stale drafts without auto-recovering', () => {
  const editor = fixture();
  const matchingAvailable = {
    id: '00000000-0000-4000-8000-000000000010',
    targetPath: '/isolated/omos.jsonc',
    baseHash: 'a'.repeat(64),
    originals: [{ path: ['agents', 'builder', 'model'], models: positions() }],
    changes: [{ path: ['agents', 'builder', 'model'], models: positions('fixture/recovered') }],
  };
  const matchingStale = {
    id: '00000000-0000-4000-8000-000000000011',
    targetPath: '/isolated/omos.jsonc',
    baseHash: 'b'.repeat(64),
    originals: [{ path: ['agents', 'builder', 'model'], models: positions() }],
    changes: [{ path: ['agents', 'builder', 'model'], models: positions('fixture/stale') }],
  };
  const matchingMarketplacePending = {
    id: '00000000-0000-4000-8000-000000000013',
    version: 2,
    revision: 1,
    targetPath: '/isolated/omos.jsonc',
    baseHash: 'a'.repeat(64),
    originals: [],
    changes: [],
    marketplace: {
      sourceGeneration: 'cat-1',
      catalogFingerprint: 'fp-1',
      edits: [{ preset: 'quality', packageIds: ['pkg-a'], creations: [] }],
      originals: [{ preset: 'quality', selectionPresent: false, packageIds: [] }],
      identities: [{ id: 'pkg-a', version: '1.0.0', agentName: 'spec', digest: 'c'.repeat(64) }],
    },
  };
  const matchingFutureVersion = {
    id: '00000000-0000-4000-8000-000000000014',
    version: 99,
    targetPath: '/isolated/omos.jsonc',
    baseHash: 'a'.repeat(64),
  };
  const matchingReadOnly = {
    id: '00000000-0000-4000-8000-000000000015',
    targetPath: '/isolated/omos.jsonc',
    baseHash: 'a'.repeat(64),
    readOnly: true,
    originals: [],
    changes: [],
  };
  const otherTarget = {
    id: '00000000-0000-4000-8000-000000000012',
    targetPath: '/isolated/other.jsonc',
    baseHash: 'a'.repeat(64),
    originals: [{ path: ['agents', 'builder', 'model'], models: positions() }],
    changes: [{ path: ['agents', 'builder', 'model'], models: positions('fixture/other') }],
  };

  assert.equal(reopenDraftNotice(null, [matchingAvailable]), null);
  assert.equal(reopenDraftNotice(editor, []), null);
  assert.equal(reopenDraftNotice(editor, [otherTarget]), null);

  const singleAvailable = reopenDraftNotice(editor, [matchingAvailable, otherTarget]);
  assert.deepEqual(singleAvailable, {
    count: 1,
    availableCount: 1,
    pendingMarketplaceCount: 0,
    inspectOnlyCount: 0,
    staleCount: 0,
    message: '1 stored draft matches this file from an earlier session. Open Drafts to inspect or recover it.',
  });

  const pendingMarket = reopenDraftNotice(editor, [matchingMarketplacePending]);
  assert.equal(pendingMarket.count, 1);
  assert.equal(pendingMarket.pendingMarketplaceCount, 1);
  assert.equal(pendingMarket.staleCount, 0);
  assert.match(pendingMarket.message, /package verification needed/i);
  assert.doesNotMatch(pendingMarket.message, /\bstale\b/i);

  const inspectOnly = reopenDraftNotice(editor, [matchingFutureVersion, matchingReadOnly]);
  assert.equal(inspectOnly.count, 2);
  assert.equal(inspectOnly.inspectOnlyCount, 2);
  assert.equal(inspectOnly.staleCount, 0);
  assert.match(inspectOnly.message, /2 inspect-only stored drafts/);
  assert.doesNotMatch(inspectOnly.message, /\bstale\b/i);

  const mixed = reopenDraftNotice(editor, [matchingAvailable, matchingStale]);
  assert.equal(mixed.count, 2);
  assert.equal(mixed.availableCount, 1);
  assert.equal(mixed.staleCount, 1);
  assert.match(mixed.message, /2 stored drafts.*1 ready to recover.*Open Drafts/);

  const staleOnly = reopenDraftNotice(editor, [matchingStale]);
  assert.equal(staleOnly.count, 1);
  assert.equal(staleOnly.availableCount, 0);
  assert.equal(staleOnly.staleCount, 1);
  assert.match(staleOnly.message, /1 stale stored draft.*Open Drafts to inspect it/);

  // Never auto-recovers the editor.
  assert.equal(dirtyGroups(editor).length, 0);

  // Suppressed when editor is dirty, unknown, or conflicted.
  editor.conflict = { baseHash: 'c'.repeat(64) };
  assert.equal(reopenDraftNotice(editor, [matchingAvailable]), null);
  editor.conflict = null;
  editor.unknown = {};
  assert.equal(reopenDraftNotice(editor, [matchingAvailable]), null);
  editor.unknown = null;
  changed(editor);
  assert.equal(reopenDraftNotice(editor, [matchingAvailable]), null);
});

test('pageDirtyState prioritizes unknown saves, active mutations, queue edits, stored drafts, and open dialog forms', () => {
  const editor = fixture();
  assert.deepEqual(pageDirtyState(null, ''), { dirty: false });
  assert.deepEqual(pageDirtyState(editor, ''), { dirty: false });
  assert.deepEqual(pageDirtyState(editor, 'load'), { dirty: false });
  assert.deepEqual(pageDirtyState(editor, 'preview'), { dirty: false });

  // Open modal form input marks page dirty even when queues are clean.
  assert.deepEqual(pageDirtyState(editor, '', { openFormReason: '  Unsaved   server settings changes. ' }), {
    dirty: true,
    reason: 'Unsaved server settings changes.',
  });
  const longReason = pageDirtyState(editor, '', { openFormReason: 'x'.repeat(300) });
  assert.equal(longReason.dirty, true);
  assert.equal(longReason.reason.length, PAGE_DIRTY_REASON_MAX);

  // Import preview keeps dirty state when zero queues apply but JSON text remains editable via Back.
  assert.equal(importPreviewDirtyReason({ applicableCount: 2 }, '{"queues":[]}'), 'Unstaged queue import preview.');
  assert.equal(importPreviewDirtyReason({ applicableCount: 0 }, '{"queues":[]}'), 'Unsaved queue import JSON.');
  assert.equal(importPreviewDirtyReason({ applicableCount: 0 }, '   '), '');
  assert.deepEqual(
    pageDirtyState(editor, '', { openFormReason: importPreviewDirtyReason({ applicableCount: 0 }, '{"queues":[]}') }),
    { dirty: true, reason: 'Unsaved queue import JSON.' },
  );
  assert.deepEqual(
    pageDirtyState(editor, '', { openFormReason: '' }),
    { dirty: false },
  );

  // Leftover stored draft takes precedence over dialog form.
  assert.deepEqual(pageDirtyState(editor, '', { hasStoredDraft: true, openFormReason: 'Unsaved settings.' }), {
    dirty: true,
    reason: 'A stored draft still remains on the server.',
  });

  // Queue edits report unsaved count and whether a recovery draft is synced.
  changed(editor);
  const unsynced = pageDirtyState(editor, '', { draftStored: false });
  assert.equal(unsynced.dirty, true);
  assert.match(unsynced.reason, /1 queue changed/);
  assert.match(unsynced.reason, /not stored on the server yet/i);

  const synced = pageDirtyState(editor, '', { draftStored: true });
  assert.equal(synced.dirty, true);
  assert.match(synced.reason, /1 queue changed/);
  assert.match(synced.reason, /recovery draft is stored/i);

  // In-flight mutating operations take precedence over ordinary edits.
  for (const op of ['commit', 'settings', 'discard', 'draft-delete']) {
    const busy = pageDirtyState(editor, op, { draftStored: true });
    assert.equal(busy.dirty, true);
    assert.match(busy.reason, /operation is still in progress/i);
  }

  // Unknown or pendingCommit takes highest priority.
  editor.pendingCommit = { saved: snapshot(editor) };
  assert.match(pageDirtyState(editor, 'commit').reason, /Save outcome is still unknown/i);
  editor.pendingCommit = null;
  editor.unknown = { saved: snapshot(editor) };
  assert.match(pageDirtyState(editor, '').reason, /Save outcome is still unknown/i);
});

test('draft controller tracks isCurrentSynced accurately across schedule, persist, edits, failures, and remove', async () => {
  const editor = fixture();
  let failPost = false;
  const { drafts } = draftsFor(editor, async (_path, _body, method) => {
    if (failPost && !method) throw new Error('offline');
    return {};
  });
  assert.equal(drafts.isCurrentSynced(), false);
  changed(editor);
  drafts.schedule();
  assert.equal(drafts.isCurrentSynced(), false);
  assert.equal(await drafts.persist(), true);
  assert.equal(drafts.isCurrentSynced(), true);

  // A new edit invalidates the synced revision immediately.
  replaceModels(editor, editor.groups[0].id, positions('fixture/newer'));
  assert.equal(drafts.isCurrentSynced(), false);

  // Failed POST keeps isCurrentSynced false even though hasStored is true.
  failPost = true;
  assert.equal(await drafts.persist(), false);
  assert.equal(drafts.hasStored('frame-a'), true);
  assert.equal(drafts.isCurrentSynced(), false);

  // Successful POST marks current revision synced; acknowledging a save changes baseHash
  // without incrementing revision, which must immediately invalidate synced until re-persisted.
  failPost = false;
  assert.equal(await drafts.persist(), true);
  assert.equal(drafts.isCurrentSynced(), true);
  acknowledgeSave(editor, { saved: { baseHash: editor.baseHash, changes: [], marketplace: null, primaryCreations: [] } }, { baseHash: 'b'.repeat(64) });
  assert.equal(drafts.isCurrentSynced(), false);
  assert.equal(await drafts.persist(), true);
  assert.equal(drafts.isCurrentSynced(), true);
  assert.equal(await drafts.remove('frame-a'), true);
  assert.equal(drafts.isCurrentSynced(), false);
});

test('canUseHostModelPicker gates on features.modelPicker and absence of custom OpenCode CLI overrides', () => {
  const defaultSettings = {
    configFile: '/isolated/other-omos.jsonc',
    opencodeBin: 'opencode',
    modelCwd: '/isolated/home',
    opencodeConfigDir: '',
  };
  assert.equal(canUseHostModelPicker({ supportsModelPicker: true, settings: defaultSettings, customModelContext: false }), true);
  assert.equal(canUseHostModelPicker({ supportsModelPicker: false, settings: defaultSettings, customModelContext: false }), false);
  assert.equal(canUseHostModelPicker({ supportsModelPicker: true, settings: null, customModelContext: false }), false);
  assert.equal(canUseHostModelPicker({ supportsModelPicker: true, settings: defaultSettings, customModelContext: null }), false);
  assert.equal(canUseHostModelPicker({ supportsModelPicker: true, settings: defaultSettings, customModelContext: true }), false);
  assert.equal(canUseHostModelPicker({
    supportsModelPicker: true,
    settings: { ...defaultSettings, opencodeBin: '/custom/opencode' },
    customModelContext: false,
  }), false);
  assert.equal(canUseHostModelPicker({
    supportsModelPicker: true,
    settings: { ...defaultSettings, opencodeConfigDir: '/custom/cfg' },
    customModelContext: false,
  }), false);
});

test('toGuestModelRef and fromGuestModelRef preserve nested model IDs and reject invalid or placeholder IDs', () => {
  assert.deepEqual(toGuestModelRef('openai/gpt-5'), { providerID: 'openai', modelID: 'gpt-5' });
  assert.deepEqual(toGuestModelRef('openrouter/anthropic/claude-sonnet-4'), {
    providerID: 'openrouter',
    modelID: 'anthropic/claude-sonnet-4',
  });
  assert.equal(toGuestModelRef(''), undefined);
  assert.equal(toGuestModelRef('no-slash'), undefined);
  assert.equal(toGuestModelRef('openai/${env:MODEL}'), undefined);
  assert.equal(toGuestModelRef(`${'a'.repeat(129)}/model`), undefined);
  assert.equal(toGuestModelRef(`openai/${'m'.repeat(257)}`), undefined);

  assert.equal(fromGuestModelRef({ providerID: 'openai', modelID: 'gpt-5' }), 'openai/gpt-5');
  assert.equal(fromGuestModelRef({ providerID: 'openrouter', modelID: 'anthropic/claude-sonnet-4' }), 'openrouter/anthropic/claude-sonnet-4');
  assert.equal(fromGuestModelRef({ providerID: 'bad/provider', modelID: 'gpt-5' }), null);
  assert.equal(fromGuestModelRef({ providerID: 'openai', modelID: '${env:MODEL}' }), null);
  assert.equal(fromGuestModelRef({ providerID: '', modelID: 'gpt-5' }), null);
  assert.equal(fromGuestModelRef(null), null);
});

test('runHostModelPick invokes pickModel synchronously, preserves variants through applyModelPick, and handles cancel/errors/stale state', async () => {
  const editor = fixture();
  replaceModels(editor, editor.groups[0].id, [{ id: 'openai/gpt-4', variant: 'high' }]);
  const pending = beginModelPick(editor, editor.groups[0].id, 0, false);

  const busyLog = [];
  const errors = [];
  let invokedSync = false;
  let receivedRequest = null;
  const pickDeferred = deferred();
  const runPromise = runHostModelPick({
    pickModel(request) {
      invokedSync = true;
      receivedRequest = request;
      return pickDeferred.promise;
    },
    currentId: editor.groups[0].models[0].id,
    isCurrent: () => true,
    apply(id) {
      assert.equal(applyModelPick(editor, pending, id), true);
    },
    onError: message => errors.push(message),
    onBusy: busy => busyLog.push(busy),
  });
  assert.equal(invokedSync, true, 'pickModel must be called synchronously inside the click handler');
  assert.deepEqual(receivedRequest, { current: { providerID: 'openai', modelID: 'gpt-4' } });
  assert.deepEqual(busyLog, [true]);

  pickDeferred.resolve({ providerID: 'anthropic', modelID: 'claude-sonnet-4' });
  assert.equal(await runPromise, true);
  assert.deepEqual(busyLog, [true, false]);
  assert.deepEqual(errors, []);
  assert.deepEqual(editor.groups[0].models, [{ id: 'anthropic/claude-sonnet-4', variant: 'high' }]);

  // Cancel returns null: no error and no edit
  const beforeCancel = clone(editor.groups[0].models);
  assert.equal(await runHostModelPick({
    pickModel: async () => null,
    currentId: '',
    apply() { assert.fail('must not apply on cancel'); },
    onError: message => errors.push(message),
  }), false);
  assert.deepEqual(editor.groups[0].models, beforeCancel);
  assert.deepEqual(errors, []);

  // Placeholder ID from host is rejected cleanly
  assert.equal(await runHostModelPick({
    pickModel: async () => ({ providerID: 'openai', modelID: '${env:SECRET}' }),
    apply() { assert.fail('must not apply invalid ID'); },
    onError: message => errors.push(message),
  }), false);
  assert.match(errors.at(-1), /not supported/);

  // Rejected host call reports error and clears busy
  const busyErr = [];
  assert.equal(await runHostModelPick({
    pickModel: async () => { throw new Error('Picker already open.'); },
    apply() { assert.fail('must not apply on rejection'); },
    onError: message => errors.push(message),
    onBusy: busy => busyErr.push(busy),
  }), false);
  assert.equal(errors.at(-1), 'Picker already open.');
  assert.deepEqual(busyErr, [true, false]);

  // Stale result when picker closed before resolution is ignored
  let currentOpen = true;
  const staleDeferred = deferred();
  const staleRun = runHostModelPick({
    pickModel: () => staleDeferred.promise,
    isCurrent: () => currentOpen,
    apply() { assert.fail('stale result must not apply'); },
    onError: message => errors.push(message),
  });
  currentOpen = false;
  staleDeferred.resolve({ providerID: 'openai', modelID: 'gpt-5' });
  assert.equal(await staleRun, false);
});

test('catalogPollDelayMs uses fast fallback when push is unavailable, bounded watchdog when push is active, and fences reversed catalog responses', async () => {
  assert.equal(shouldPollCatalog({ state: 'loading', pushAvailable: true }, { hostPushAvailable: true }), false);
  assert.equal(shouldPollCatalog({ state: 'loading', pushAvailable: false }, { hostPushAvailable: true }), true);
  assert.equal(shouldPollCatalog({ state: 'loading', pushAvailable: true }, { hostPushAvailable: false }), true);
  assert.equal(shouldPollCatalog({ state: 'loading' }, { hostPushAvailable: true }), true);
  assert.equal(shouldPollCatalog({ state: 'ready', pushAvailable: false }, { hostPushAvailable: false }), false);
  assert.equal(shouldPollCatalog({ state: 'error', pushAvailable: false }, { hostPushAvailable: false }), false);

  assert.equal(catalogPollDelayMs({ state: 'loading', pushAvailable: true }, { hostPushAvailable: true }), CATALOG_PUSH_WATCHDOG_MS);
  assert.equal(catalogPollDelayMs({ state: 'loading', pushAvailable: false }, { hostPushAvailable: true }), CATALOG_FALLBACK_POLL_MS);
  assert.equal(catalogPollDelayMs({ state: 'loading', pushAvailable: true }, { hostPushAvailable: false }), CATALOG_FALLBACK_POLL_MS);
  assert.equal(catalogPollDelayMs({ state: 'ready', pushAvailable: true }, { hostPushAvailable: true }), null);
  assert.equal(catalogPollDelayMs({ state: 'error', pushAvailable: true }, { hostPushAvailable: true }), null);

  assert.equal(shouldHandleCatalogEvent({ topic: 'catalog-updated', data: { generation: 'g1' } }, 'g1'), true);
  assert.equal(shouldHandleCatalogEvent({ topic: 'catalog-updated', data: { generation: 'g1' } }, null), true);
  assert.equal(shouldHandleCatalogEvent({ topic: 'catalog-updated', data: { generation: 'g1' } }, 'g2'), false);
  assert.equal(shouldHandleCatalogEvent({ topic: 'other-topic', data: { generation: 'g1' } }, 'g1'), false);
  assert.equal(shouldHandleCatalogEvent(null, 'g1'), false);

  // Reversed response ordering within the same target generation:
  // initial slow loading response arrives AFTER a push-triggered ready response and must not overwrite it.
  const targetFence = createRequestFence();
  const runner = createCatalogRequestRunner({ targetFence });
  const sequence = targetFence.begin();
  const slowInitial = deferred();
  const fastPushTriggered = deferred();
  const observed = [];

  const firstRun = runner.run(sequence, () => slowInitial.promise, {
    success: value => observed.push(value),
  });
  const secondRun = runner.run(sequence, () => fastPushTriggered.promise, {
    success: value => observed.push(value),
  });

  fastPushTriggered.resolve({ state: 'ready', flat: ['openai/gpt-5'] });
  await secondRun;
  slowInitial.resolve({ state: 'loading', flat: [] });
  await firstRun;

  assert.deepEqual(observed, [{ state: 'ready', flat: ['openai/gpt-5'] }]);

  // Target invalidation also blocks in-flight catalog reads.
  const staleRead = deferred();
  const thirdRun = runner.run(sequence, () => staleRead.promise, {
    success: value => observed.push(value),
  });
  targetFence.invalidate();
  staleRead.resolve({ state: 'ready', flat: ['stale/model'] });
  await thirdRun;
  assert.equal(observed.length, 1);
});

test('parsePageHostSettings and hostSettingsReloadDisposition protect drafts and unknown outcomes across native setting updates', () => {
  const baseline = parsePageHostSettings({
    'config-path': '/srv/omos.jsonc',
    'opencode-binary': '',
    'server-cwd': '',
    'opencode-config-dir': '',
    'prefer-host-picker': 'false',
  });
  assert.equal(baseline.configPath, '/srv/omos.jsonc');
  assert.equal(baseline.preferHostPicker, false);

  const toggledOnly = parsePageHostSettings({
    'config-path': '/srv/omos.jsonc',
    'prefer-host-picker': 'true',
  });
  assert.equal(toggledOnly.preferHostPicker, true);
  assert.equal(toggledOnly.coreKey, baseline.coreKey, 'prefer-host-picker must not change coreKey');

  const retargeted = parsePageHostSettings({
    'config-path': '/srv/other.jsonc',
    'prefer-host-picker': 'true',
  });
  assert.notEqual(retargeted.coreKey, baseline.coreKey);

  const editor = fixture();
  assert.equal(hostSettingsReloadDisposition({ editor, previousKey: null, nextKey: baseline.coreKey }), 'initial');
  assert.equal(hostSettingsReloadDisposition({ editor, previousKey: baseline.coreKey, nextKey: toggledOnly.coreKey }), 'noop');
  assert.equal(hostSettingsReloadDisposition({ editor, previousKey: baseline.coreKey, nextKey: retargeted.coreKey }), 'reload');
  assert.equal(hostSettingsReloadDisposition({ editor, operation: 'commit', previousKey: baseline.coreKey, nextKey: retargeted.coreKey }), 'defer');
  assert.equal(hostSettingsReloadDisposition({ editor, dialogOpen: true, previousKey: baseline.coreKey, nextKey: retargeted.coreKey }), 'defer');
  assert.equal(hostSettingsReloadDisposition({ editor, pickerOpen: true, previousKey: baseline.coreKey, nextKey: retargeted.coreKey }), 'defer');

  // Dirty editor retains unsaved edits instead of silently reloading.
  changed(editor);
  assert.equal(hostSettingsReloadDisposition({ editor, previousKey: baseline.coreKey, nextKey: retargeted.coreKey }), 'dirty-warning');

  // Unknown save outcome stays blocked until explicitly reconciled or abandoned.
  editor.unknown = { saved: snapshot(editor) };
  assert.equal(hostSettingsReloadDisposition({ editor, previousKey: baseline.coreKey, nextKey: retargeted.coreKey }), 'blocked-unknown');
  editor.unknown = null;
  editor.pendingCommit = { saved: snapshot(editor) };
  assert.equal(hostSettingsReloadDisposition({ editor, previousKey: baseline.coreKey, nextKey: retargeted.coreKey }), 'blocked-unknown');

  // Coordinator retains deferred pending changes across dialogs/operations, invalidates obsolete loads,
  // and re-evaluates dirty/unknown guards when the blocking action finishes.
  const coord = createHostSettingsCoordinator();
  const cleanEditor = fixture();
  assert.equal(coord.receive({ 'config-path': '/srv/a.jsonc' }, { editor: cleanEditor }).action, 'initial');
  assert.equal(coord.hasPending(), false);

  // Change while a modal dialog (e.g. Custom variant) is open defers and stays pending.
  const whileDialog = coord.receive({ 'config-path': '/srv/b.jsonc' }, { editor: cleanEditor, dialogOpen: true });
  assert.equal(whileDialog.action, 'defer');
  assert.equal(coord.hasPending(), true);

  // Closing the dialog without edits flushes to a reload!
  const afterDialogClean = coord.flush({ editor: cleanEditor, dialogOpen: false });
  assert.equal(afterDialogClean.action, 'reload');
  assert.equal(afterDialogClean.invalidateLoad, false);
  assert.equal(coord.hasPending(), false);

  // Second change arriving mid-load supersedes the obsolete in-flight load immediately!
  const midLoad = coord.receive({ 'config-path': '/srv/c.jsonc' }, { editor: cleanEditor, operation: 'load' });
  assert.equal(midLoad.action, 'reload');
  assert.equal(midLoad.invalidateLoad, true);
  assert.equal(coord.hasPending(), false);

  // Change deferred while dialog is open, then user stages an edit before closing -> flushes to dirty-warning.
  const whileDialog2 = coord.receive({ 'config-path': '/srv/d.jsonc' }, { editor: cleanEditor, dialogOpen: true });
  assert.equal(whileDialog2.action, 'defer');
  assert.equal(coord.hasPending(), true);
  changed(cleanEditor);
  const afterDialogDirty = coord.flush({ editor: cleanEditor, dialogOpen: false });
  assert.equal(afterDialogDirty.action, 'dirty-warning');
  assert.equal(coord.hasPending(), false);
});

test('shouldDirectHostModelPick requires both prefer-host-picker and eligible host picker context', () => {
  const defaultSettings = {
    configFile: '/isolated/omos.jsonc',
    opencodeBin: 'opencode',
    modelCwd: '/isolated/home',
    opencodeConfigDir: '',
  };
  assert.equal(shouldDirectHostModelPick({
    preferHostPicker: true, supportsModelPicker: true, settings: defaultSettings, customModelContext: false,
  }), true);
  assert.equal(shouldDirectHostModelPick({
    preferHostPicker: false, supportsModelPicker: true, settings: defaultSettings, customModelContext: false,
  }), false);
  assert.equal(shouldDirectHostModelPick({
    preferHostPicker: true, supportsModelPicker: true, settings: defaultSettings, customModelContext: true,
  }), false);
  assert.equal(shouldDirectHostModelPick({
    preferHostPicker: true, supportsModelPicker: false, settings: defaultSettings, customModelContext: false,
  }), false);
});

test('normalizeHostLocale and formatLocaleTimestamp format draft timestamps using the host locale with safe fallback', () => {
  assert.equal(normalizeHostLocale('pt-br'), 'pt-BR');
  assert.equal(normalizeHostLocale(' de-DE '), 'de-DE');
  assert.equal(normalizeHostLocale('not_a_valid_locale!!!'), undefined);
  assert.equal(normalizeHostLocale(''), undefined);

  const iso = '2026-12-19T14:30:00.000Z';
  const enFormatted = formatLocaleTimestamp(iso, 'en-US');
  const deFormatted = formatLocaleTimestamp(iso, 'de-DE');
  const expectedEn = new Intl.DateTimeFormat('en-US', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso));
  const expectedDe = new Intl.DateTimeFormat('de-DE', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso));
  assert.equal(enFormatted, expectedEn);
  assert.equal(deFormatted, expectedDe);
  assert.notEqual(enFormatted, deFormatted);

  // Invalid timestamps return empty string; invalid locale falls back gracefully without throwing.
  assert.equal(formatLocaleTimestamp('not-a-date', 'en-US'), '');
  assert.equal(formatLocaleTimestamp(null, 'en-US'), '');
  assert.ok(formatLocaleTimestamp(iso, 'invalid!!!').length > 0);
});
