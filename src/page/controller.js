import { GUEST_MODEL_ID_MAX, GUEST_MODEL_PROVIDER_ID_MAX, isOpenChamberLocale } from '@openchamber/sdk';
import {
  clone, dirtyGroups, editLimit, isDirty, validModels, validModelId, replaceModels, makeDraft, validateChanges,
  confirmPaste, marketplaceSelectionCount,
  selectQueue, hasPendingEdits,
  draftHasOperations, validateDraftChanges, isPendingMarketplaceQueue,
  inspectableDraft, recoveryStatus,
} from './editor-state.js';

export const PAGE_DIRTY_REASON_MAX = 200;

// Used by every target-scoped read, including its failure and completion paths.
export function createRequestFence() {
  let version = 0;
  const current = token => token === version;
  return {
    begin: () => ++version,
    invalidate: () => ++version,
    current,
    token: () => version,
    async run(token, request, { success, failure, finished } = {}) {
      try {
        const result = await request();
        if (current(token)) await success?.(result);
      } catch (error) {
        if (current(token)) await failure?.(error);
      } finally {
        if (current(token)) await finished?.();
      }
    },
  };
}

export function createOperations(onChange = () => {}) {
  let active = null;
  return {
    begin(name) { active = { name }; onChange(name); return active; },
    owns(token) { return token === active; },
    finish(token) {
      if (token !== active) return false;
      active = null; onChange(''); return true;
    },
    get name() { return active?.name || ''; },
  };
}

function storableDraft(draft) {
  const entries = [...draft.changes, ...draft.originals, ...(draft.marketplace?.edits.flatMap(edit => edit.creations) || []),
    ...(draft.primaryCreations || [])];
  return draft.changes.length <= 1000 && entries.every(entry => validModels(entry.models)
    && entry.models.every(model => model.variant.length <= 500 && !/[\r\n\0]/.test(model.variant)))
    && new TextEncoder().encode(JSON.stringify(draft)).length <= 64 * 1024;
}

// One serial queue per frame. A discard drains prior writes; it never creates a
// new write just to delete it. Invalid state cannot replace the last valid draft.
export function createDraftController({ request, getState, getId, onStatus = () => {},
  setTimer = setTimeout, clearTimer = clearTimeout, delay = 650 }) {
  let chain = Promise.resolve(true);
  let timer;
  const stored = new Set();
  let synced = null;
  const cancel = () => { clearTimer(timer); timer = undefined; };
  const enqueue = action => { chain = chain.catch(() => false).then(action); return chain; };
  const current = (editor, revision, id) => getState() === editor && editor.revision === revision && getId() === id;
  async function remove(id = getId()) {
    return enqueue(async () => {
      if (synced?.id === id) synced = null;
      if (!stored.has(id)) return true;
      try {
        await request(`/drafts/${encodeURIComponent(id)}`, undefined, 'DELETE');
        stored.delete(id);
        return true;
      } catch (error) {
        if (error?.status === 404 || error?.code === 'DRAFT_NOT_FOUND') {
          stored.delete(id);
          return true;
        }
        if (id === getId()) onStatus(`Stored draft could not be removed. ${error.message}`, true);
        return false;
      }
    });
  }
  function persist({ keepStoredWhenClean = false } = {}) {
    cancel();
    const editor = getState();
    if (!editor) return chain;
    const revision = editor.revision;
    const id = getId();
    const draft = makeDraft(editor, id);
    if (!validateDraftChanges(editor) || !storableDraft(draft)) {
      if (synced?.id === id) synced = null;
      onStatus('This draft cannot be stored yet. The earlier stored draft is unchanged. Complete valid model IDs and supported draft values before closing this page.', true);
      return Promise.resolve(false);
    }
    if (!draftHasOperations(draft)) {
      if (synced?.id === id) synced = null;
      if (keepStoredWhenClean) return chain;
      return remove(id).then(ok => {
        if (ok && current(editor, revision, id)) onStatus('No pending draft');
        return ok;
      });
    }
    return enqueue(async () => {
      stored.add(id);
      try {
        await request('/drafts', draft);
        if (current(editor, revision, id) && editor.baseHash === draft.baseHash && editor.target?.path === draft.targetPath) {
          synced = { editor, revision, id, baseHash: draft.baseHash, targetPath: draft.targetPath };
          onStatus('Draft stored on server');
        }
        return true;
      } catch (error) {
        if (synced?.id === id) synced = null;
        if (current(editor, revision, id)) onStatus(`Draft could not be stored. ${error.message} Keep this page open or save explicitly.`, true);
        return false;
      }
    });
  }
  return {
    persist, remove, cancel,
    hasStored: id => stored.has(id),
    isCurrentSynced: () => {
      const editor = getState();
      return Boolean(
        editor && synced && synced.editor === editor && synced.revision === editor.revision
        && synced.baseHash === editor.baseHash && synced.targetPath === editor.target?.path
        && synced.id === getId() && stored.has(synced.id),
      );
    },
    schedule() { cancel(); synced = null; onStatus('Draft waiting to be stored'); timer = setTimer(() => { void persist(); }, delay); },
    async drain() { cancel(); await chain; },
  };
}

export async function discardEdits({ drafts, operations, stillCurrent, apply, afterIsCurrent = () => true, after }) {
  const task = operations.begin('discard');
  try {
    await drafts.drain();
    if (!stillCurrent()) { drafts.schedule(); return false; }
    apply();
    await drafts.persist();
    if (!afterIsCurrent()) { drafts.schedule(); return false; }
    await after?.();
    return true;
  } finally { operations.finish(task); }
}

export async function changeSettings({ drafts, operations, requests, invalidateCatalog, values,
  preserveDraft = false, expectedGeneration, stillCurrent = () => true, post, apply }) {
  const task = operations.begin('settings');
  requests.invalidate();
  invalidateCatalog();
  try {
    await drafts.drain();
    if (!stillCurrent()) throw new Error('The draft changed while preparing settings. Newer edits were kept. Review the settings change again.');
    // Unknown writes keep their recovery record. A failed best-effort store must
    // not trap the user on a missing file or an obsolete settings generation.
    const preserved = preserveDraft ? await drafts.persist({ keepStoredWhenClean: true }) : true;
    if (!stillCurrent()) throw new Error('The draft changed while preparing settings. Newer edits were kept. Review the settings change again.');
    const result = await post(clone(values));
    if (!result?.settings || !['configFile', 'opencodeBin', 'modelCwd', 'opencodeConfigDir']
      .every(key => typeof result.settings[key] === 'string') || typeof result.generation !== 'string'
      || !result.generation || result.generation === expectedGeneration) {
      throw new Error('The settings generation change could not be verified. The earlier save outcome remains unknown if a check was pending. Inspect Settings and confirm the switch again.');
    }
    await apply(result, { preserved });
    return result;
  } finally { operations.finish(task); }
}

export function beginModelPick(editor, groupId, index, adding = false) {
  const group = editor?.groups.find(group => group.id === groupId);
  if (!group || editLimit(group) || !Number.isInteger(index)
    || (adding ? index !== group.models.length || index >= 50 : index < 0 || index >= group.models.length)) return null;
  return { groupId, index, adding, revision: editor.revision, generation: editor.target.generation };
}
export function applyModelPick(editor, pending, id) {
  const group = editor?.groups.find(group => group.id === pending?.groupId);
  if (!pending || !group || !validModelId(id) || editLimit(group)
    || pending.revision !== editor.revision || pending.generation !== editor.target.generation
    || (pending.adding ? pending.index !== group.models.length || group.models.length >= 50
      : pending.index < 0 || pending.index >= group.models.length)) return false;
  const models = clone(group.models);
  if (pending.adding) models.push({ id, variant: '' });
  else models[pending.index].id = id;
  replaceModels(editor, group.id, models);
  return true;
}

export function handlePickerKey(event, { fromSearch, query, ids, navigate, pick, close }) {
  if (event.defaultPrevented || event.isComposing) return false;
  if (event.key === 'Escape') { event.preventDefault(); close(); return true; }
  if (!fromSearch) return false;
  if (event.key === 'Enter') {
    const typed = query.trim();
    const id = ids.find(id => id === typed) || ids[0] || (validModelId(typed) ? typed : null);
    if (id) { event.preventDefault(); pick(id); return true; }
    return false;
  }
  // The SDK owns the actual arrow/Ctrl+N/P mapping and active list selection.
  return navigate(event);
}

export function queueActions(editor, group, operation) {
  if (!editor || !group) return [];
  const busy = Boolean(operation);
  const pendingCreation = isPendingMarketplaceQueue(group) || (group.primaryCreation && !group.primaryCreation.saved);
  return [
    { id: 'copy', label: 'Copy queue', disabled: busy || !validModels(group.models) },
    { id: 'paste', label: 'Paste copied queue', disabled: busy || Boolean(editLimit(group)) || !editor.clipboard || editor.clipboard.source === group.id },
    { id: 'reset', label: pendingCreation ? 'Reset staged queue' : 'Reset queue edits', disabled: busy || !isDirty(group) || Boolean(editor.unknown || editor.pendingCommit) },
  ];
}

export function reloadDisposition(editor, operation) {
  if (operation) return 'busy';
  if (editor?.unknown || editor?.pendingCommit) return 'unknown';
  return editor && hasPendingEdits(editor) ? 'confirm' : 'load';
}

export function closeDisposition(editor, operation, { hasStoredDraft = false } = {}) {
  if (operation) return 'busy';
  if (editor?.unknown || editor?.pendingCommit) return 'unknown';
  return (editor && hasPendingEdits(editor)) || hasStoredDraft ? 'confirm' : 'close';
}

export function pageDirtyState(editor, operation, { hasStoredDraft = false, draftStored = false, openFormReason = '' } = {}) {
  if (editor?.unknown || editor?.pendingCommit) {
    return { dirty: true, reason: 'Save outcome is still unknown. Check the file outcome before leaving.' };
  }
  if (['commit', 'settings', 'discard', 'draft-delete'].includes(operation)) {
    return { dirty: true, reason: 'An operation is still in progress. Wait for it to finish before leaving.' };
  }
  if (editor && hasPendingEdits(editor)) {
    const dirty = dirtyGroups(editor).length;
    const selections = marketplaceSelectionCount(editor);
    const summary = [
      dirty ? `${dirty} ${dirty === 1 ? 'queue' : 'queues'} changed` : '',
      selections ? `${selections} ${selections === 1 ? 'preset selection' : 'preset selections'} staged` : '',
    ].filter(Boolean).join(' and ') || 'Unsaved edits';
    const note = draftStored
      ? 'A recovery draft is stored on the server.'
      : 'Draft is not stored on the server yet.';
    return {
      dirty: true,
      reason: `${summary} — not saved to the OMOS file yet. ${note}`.slice(0, PAGE_DIRTY_REASON_MAX),
    };
  }
  if (hasStoredDraft) {
    return { dirty: true, reason: 'A stored draft still remains on the server.' };
  }
  const formReason = typeof openFormReason === 'string'
    ? openFormReason.replace(/\s+/g, ' ').trim().slice(0, PAGE_DIRTY_REASON_MAX).trim()
    : '';
  if (formReason) {
    return { dirty: true, reason: formReason };
  }
  return { dirty: false };
}

export function importPreviewDirtyReason(plan, rawText) {
  if (plan?.applicableCount > 0) return 'Unstaged queue import preview.';
  if (typeof rawText === 'string' && rawText.trim()) return 'Unsaved queue import JSON.';
  return '';
}

export function reopenDraftNotice(editor, drafts) {
  if (!editor || hasPendingEdits(editor) || editor.unknown || editor.conflict
    || !Array.isArray(drafts) || !drafts.length) return null;
  let availableCount = 0;
  let pendingMarketplaceCount = 0;
  let inspectOnlyCount = 0;
  let staleCount = 0;
  for (const draft of drafts) {
    if (draft?.targetPath !== editor.target.path) continue;
    const inspected = inspectableDraft(draft);
    if (inspected.targetPath !== editor.target.path) continue;
    const status = recoveryStatus(editor, draft);
    if (inspected.readOnly || status === 'unsupported-version' || status === 'read-only') {
      inspectOnlyCount += 1;
    } else if (inspected.status === 'normalized-edits' && status === 'available') {
      availableCount += 1;
    } else if (inspected.status === 'normalized-edits' && status === 'stale-marketplace') {
      pendingMarketplaceCount += 1;
    } else {
      staleCount += 1;
    }
  }
  const count = availableCount + pendingMarketplaceCount + inspectOnlyCount + staleCount;
  if (!count) return null;
  const noun = count === 1 ? 'stored draft' : 'stored drafts';
  const pronoun = count === 1 ? 'it' : 'them';
  let message;
  if (availableCount === count) {
    message = `${count} ${noun} ${count === 1 ? 'matches' : 'match'} this file from an earlier session. Open Drafts to inspect or recover ${pronoun}.`;
  } else if (availableCount > 0) {
    message = `${count} ${noun} for this file from an earlier session (${availableCount} ready to recover). Open Drafts to inspect or recover.`;
  } else if (pendingMarketplaceCount === count) {
    message = `${count} ${noun} for this file from an earlier session (package verification needed before recovery). Open Drafts to inspect or recheck.`;
  } else if (inspectOnlyCount === count) {
    message = `${count} inspect-only ${noun} for this file from an earlier session. Open Drafts to inspect ${pronoun}.`;
  } else if (staleCount === count) {
    message = `${count} stale ${noun} for this file from an earlier session. Open Drafts to inspect ${pronoun}.`;
  } else {
    const details = [
      pendingMarketplaceCount ? `${pendingMarketplaceCount} needing package verification` : '',
      inspectOnlyCount ? `${inspectOnlyCount} inspect-only` : '',
      staleCount ? `${staleCount} stale` : '',
    ].filter(Boolean).join(', ');
    message = `${count} ${noun} for this file from an earlier session (${details}). Open Drafts to inspect.`;
  }
  return { count, availableCount, pendingMarketplaceCount, inspectOnlyCount, staleCount, message };
}

export function confirmPasteWithFeedback(editor, report) {
  if (editor && confirmPaste(editor)) return true;
  report('The destination draft changed while this confirmation was open. Nothing was pasted. Cancel and paste again to review the current destination.');
  return false;
}

export function createDialogFocus(getActive, focus) {
  let origin = null;
  return {
    capture(nested) { if (!nested) origin = getActive(); },
    get origin() { return origin; },
    set origin(value) { origin = value; },
    restore() { if (origin) focus(origin); origin = null; },
  };
}

export function completeDialogAction(focus, { origin, closedEpoch, currentEpoch, isOpen, reopensDialog }) {
  if (reopensDialog && isOpen) focus.origin = origin;
  else if (!isOpen && currentEpoch === closedEpoch) { focus.origin = origin; focus.restore(); }
}

export function jumpToQueue(editor, id, view) {
  if (!editor?.groups.some(group => group.id === id) || !view) return false;
  selectQueue(editor, id);
  view.section.scrollIntoView({ block: 'start', inline: 'nearest' });
  view.name.focus({ preventScroll: true });
  return true;
}
export function actionPresentation({ variant = 'outline', intent } = {}) {
  const resolved = intent || (variant === 'destructive' ? 'destructive' : variant === 'default' ? 'positive' : 'neutral');
  return { intent: resolved, variant: resolved === 'destructive' ? 'destructive' : resolved === 'positive' ? 'default' : variant === 'default' ? 'outline' : variant };
}
export function pickerViewport(viewport, width, height, { keyboard = 0, unobscuredHeight = height } = {}) {
  const positive = (current, fallback) => Number.isFinite(current) && current > 0 ? current : fallback;
  const offset = current => Number.isFinite(current) ? current : 0;
  // The host may already have resized its iframe or the visual viewport. The
  // keyboard is a cap from the unobscured height, not a second subtraction.
  const keyboardCap = keyboard > 0 && unobscuredHeight > keyboard ? unobscuredHeight - keyboard : Infinity;
  return { left: offset(viewport?.offsetLeft), top: offset(viewport?.offsetTop),
    width: positive(viewport?.width, width), height: Math.min(positive(viewport?.height, height), keyboardCap) };
}

export function pickerTabWrap(event, active, stops) {
  if (event.key !== 'Tab' || event.defaultPrevented || !stops.length) return false;
  const first = stops[0]; const last = stops.at(-1);
  if (stops.includes(active) && active !== (event.shiftKey ? first : last)) return false;
  event.preventDefault();
  (event.shiftKey ? last : first).focus();
  return true;
}

export function canUseHostModelPicker({ supportsModelPicker = false, settings = null, customModelContext = null } = {}) {
  if (supportsModelPicker !== true) return false;
  if (customModelContext !== false) return false;
  if (!settings || typeof settings !== 'object') return false;
  if (settings.opencodeBin !== 'opencode') return false;
  if (typeof settings.opencodeConfigDir === 'string' && settings.opencodeConfigDir.length > 0) return false;
  return true;
}

export function toGuestModelRef(modelId) {
  if (typeof modelId !== 'string' || !validModelId(modelId)) return undefined;
  const slash = modelId.indexOf('/');
  if (slash <= 0 || slash >= modelId.length - 1) return undefined;
  const providerID = modelId.slice(0, slash);
  const modelID = modelId.slice(slash + 1);
  if (providerID.length > GUEST_MODEL_PROVIDER_ID_MAX || modelID.length > GUEST_MODEL_ID_MAX) return undefined;
  return { providerID, modelID };
}

export function fromGuestModelRef(ref) {
  if (!ref || typeof ref !== 'object') return null;
  if (typeof ref.providerID !== 'string' || typeof ref.modelID !== 'string') return null;
  if (!ref.providerID || !ref.modelID || ref.providerID.includes('/')) return null;
  const combined = `${ref.providerID}/${ref.modelID}`;
  return validModelId(combined) ? combined : null;
}

export async function runHostModelPick({ pickModel, currentId = '', isCurrent = () => true, apply, onError = () => {}, onBusy = () => {} }) {
  const current = toGuestModelRef(currentId);
  onBusy(true);
  let request;
  try {
    // Invoke pickModel synchronously inside the user click handler before any await.
    request = pickModel(current ? { current } : {});
  } catch (error) {
    onBusy(false);
    if (isCurrent()) onError(error?.message || 'OpenChamber model picker is unavailable.');
    return false;
  }
  try {
    const selected = await request;
    if (!isCurrent()) return false;
    if (selected === null) return false;
    const id = fromGuestModelRef(selected);
    if (!id) {
      onError('The selected model ID is not supported for OMOS queues.');
      return false;
    }
    apply(id);
    return true;
  } catch (error) {
    if (isCurrent()) onError(error?.message || 'OpenChamber model picker is unavailable.');
    return false;
  } finally {
    onBusy(false);
  }
}

export const CATALOG_FALLBACK_POLL_MS = 1400;
export const CATALOG_PUSH_WATCHDOG_MS = 15000;

export function shouldPollCatalog(catalog, { hostPushAvailable = false } = {}) {
  if (catalog?.state !== 'loading') return false;
  return !(hostPushAvailable && catalog.pushAvailable === true);
}

export function catalogPollDelayMs(catalog, { hostPushAvailable = false } = {}) {
  if (catalog?.state !== 'loading') return null;
  return shouldPollCatalog(catalog, { hostPushAvailable })
    ? CATALOG_FALLBACK_POLL_MS
    : CATALOG_PUSH_WATCHDOG_MS;
}

export function shouldHandleCatalogEvent(event, currentGeneration = null) {
  if (!event || event.topic !== 'catalog-updated') return false;
  const eventGeneration = event.data && typeof event.data === 'object' ? event.data.generation : undefined;
  if (typeof eventGeneration === 'string' && eventGeneration && currentGeneration && eventGeneration !== currentGeneration) {
    return false;
  }
  return true;
}

export function createCatalogRequestRunner({ targetFence, catalogFence = createRequestFence() }) {
  return {
    invalidate() { catalogFence.invalidate(); },
    run(sequence, request, handlers = {}) {
      const token = catalogFence.begin();
      const stillCurrent = () => targetFence.current(sequence) && catalogFence.current(token);
      return (async () => {
        try {
          const result = await request();
          if (stillCurrent()) await handlers.success?.(result);
        } catch (error) {
          if (stillCurrent()) await handlers.failure?.(error);
        } finally {
          if (stillCurrent()) await handlers.finished?.();
        }
      })();
    },
  };
}

export function normalizeHostLocale(locale) {
  if (typeof locale !== 'string') return undefined;
  const trimmed = locale.trim();
  if (!trimmed || !isOpenChamberLocale(trimmed)) return undefined;
  try {
    return Intl.getCanonicalLocales(trimmed)[0];
  } catch {
    return undefined;
  }
}

export function formatLocaleTimestamp(value, locale) {
  if (value === null || value === undefined) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const resolved = normalizeHostLocale(locale);
  if (resolved) {
    try {
      return new Intl.DateTimeFormat(resolved, { dateStyle: 'short', timeStyle: 'short' }).format(date);
    } catch { /* fall through to runtime locale */ }
  }
  return date.toLocaleString();
}

export function parsePageHostSettings(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const text = key => (typeof source[key] === 'string' ? source[key].trim() : '');
  const configPath = text('config-path');
  const opencodeBinary = text('opencode-binary');
  const serverCwd = text('server-cwd');
  const opencodeConfigDir = text('opencode-config-dir');
  const preferHostPicker = source['prefer-host-picker'] === 'true';
  return {
    configPath,
    opencodeBinary,
    serverCwd,
    opencodeConfigDir,
    preferHostPicker,
    coreKey: JSON.stringify([configPath, opencodeBinary, serverCwd, opencodeConfigDir]),
  };
}

export function hostSettingsReloadDisposition({
  editor,
  operation = '',
  dialogOpen = false,
  pickerOpen = false,
  previousKey = null,
  nextKey = '',
} = {}) {
  if (previousKey === null) return 'initial';
  if (previousKey === nextKey) return 'noop';
  if (operation || dialogOpen || pickerOpen) return 'defer';
  if (editor?.unknown || editor?.pendingCommit) return 'blocked-unknown';
  if (editor && hasPendingEdits(editor)) return 'dirty-warning';
  return 'reload';
}

export function createHostSettingsCoordinator() {
  let appliedKey = null;
  let pendingKey = null;

  function evaluate({ editor = null, operation = '', dialogOpen = false, pickerOpen = false } = {}) {
    if (pendingKey === null || pendingKey === appliedKey) {
      pendingKey = null;
      return { action: 'noop', invalidateLoad: false };
    }
    // If an earlier load is in flight and no modal/draft/unknown-outcome blocks switching,
    // supersede the obsolete load immediately instead of settling on the stale target.
    if (operation === 'load' && !dialogOpen && !pickerOpen) {
      if (editor?.unknown || editor?.pendingCommit) {
        appliedKey = pendingKey;
        pendingKey = null;
        return { action: 'blocked-unknown', invalidateLoad: false };
      }
      if (editor && hasPendingEdits(editor)) {
        appliedKey = pendingKey;
        pendingKey = null;
        return { action: 'dirty-warning', invalidateLoad: false };
      }
      appliedKey = pendingKey;
      pendingKey = null;
      return { action: 'reload', invalidateLoad: true };
    }
    const disposition = hostSettingsReloadDisposition({
      editor,
      operation,
      dialogOpen,
      pickerOpen,
      previousKey: appliedKey,
      nextKey: pendingKey,
    });
    if (disposition === 'defer') {
      return { action: 'defer', invalidateLoad: false };
    }
    appliedKey = pendingKey;
    pendingKey = null;
    return { action: disposition, invalidateLoad: false };
  }

  return {
    receive(raw, context = {}) {
      const parsed = parsePageHostSettings(raw);
      if (appliedKey === null) {
        appliedKey = parsed.coreKey;
        pendingKey = null;
        return { parsed, action: 'initial', invalidateLoad: false };
      }
      if (parsed.coreKey === appliedKey) {
        pendingKey = null;
        return { parsed, action: 'noop', invalidateLoad: false };
      }
      pendingKey = parsed.coreKey;
      const decision = evaluate(context);
      return { parsed, ...decision };
    },
    flush(context = {}) {
      return evaluate(context);
    },
    hasPending() {
      return pendingKey !== null && pendingKey !== appliedKey;
    },
  };
}

export function shouldDirectHostModelPick({
  preferHostPicker = false,
  supportsModelPicker = false,
  settings = null,
  customModelContext = null,
} = {}) {
  return preferHostPicker === true && canUseHostModelPicker({ supportsModelPicker, settings, customModelContext });
}
