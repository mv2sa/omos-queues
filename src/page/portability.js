// Portable queues-only JSON export and import. Pure data only; zero DOM dependencies.
import { MAX_MODEL_ID, MAX_VARIANT, isValidVariant, hasPlaceholder } from '../backend/model-id.js';
import {
  clone, pathKey, sameModels, normalizeModels, isDirty, editLimit,
  validModelId, validModels, replaceModels, touch, validateDraftChanges,
  beginPrimaryPick, snapshot, previewBody, makeDraft,
} from './editor-state.js';

export const EXPORT_FORMAT = 'omos-queues-export';
export const EXPORT_VERSION = 1;
export const GUEST_CLIPBOARD_TEXT_MAX = 32000;
export const GUEST_REQUEST_BODY_MAX = 64000;
export const HOST_PROXY_BODY_MAX = 80 * 1024;
export const MAX_IMPORT_BYTES = 256 * 1024;
export const MAX_DRAFT_BYTES = 64 * 1024;
export const MAX_QUEUES = 1000;
export const MAX_POSITIONS = 50;
export const MAX_PRIMARY_CREATIONS = 64;
export const BUILD_SKIP_REASON = 'OpenCode manages Build; adding an OMOS queue could register a different agent.';

const MAX_JSON_DEPTH = 6;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_SEGMENT_LENGTH = 500;
const DUMMY_DRAFT_ID = '00000000-0000-4000-8000-000000000000';

const encoder = new TextEncoder();
const utf8Bytes = text => encoder.encode(text).length;
const clip = (value, max = 80) => {
  const text = String(value);
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.getPrototypeOf(value) === Object.prototype;

export function isBuildPrimaryPath(path) {
  if (!Array.isArray(path) || path.at(-1) !== 'model') return false;
  if (path.length === 3 && path[0] === 'agents' && path[1] === 'build') return true;
  if (path.length === 4 && path[0] === 'presets' && path[2] === 'build') return true;
  if (path.length === 5 && path[0] === 'presets' && path[2] === 'agents' && path[3] === 'build') return true;
  return false;
}

export function classifyQueuePath(path) {
  if (!Array.isArray(path) || path.at(-1) !== 'model') return null;
  if (path.length === 3 && path[0] === 'agents') {
    return { kind: 'agent', agent: path[1], label: `agent · ${path[1]}` };
  }
  if (path.length === 4 && path[0] === 'presets') {
    return { kind: 'preset', layout: 'flat', preset: path[1], agent: path[2], label: `preset ${path[1]} · ${path[2]}` };
  }
  if (path.length === 5 && path[0] === 'presets' && path[2] === 'agents') {
    return { kind: 'preset', layout: 'structured', preset: path[1], agent: path[3], label: `preset ${path[1]} · ${path[3]}` };
  }
  if (path.length === 5 && path[0] === 'council' && path[1] === 'presets') {
    return { kind: 'council', preset: path[2], seat: path[3], label: `council ${path[2]} seat · ${path[3]}` };
  }
  return null;
}

function compactModel({ id, variant }) {
  return variant ? { id, variant } : { id };
}

function safePathSegment(segment) {
  return typeof segment === 'string' && segment.length > 0 && segment.length <= MAX_SEGMENT_LENGTH
    && !CONTROL_CHARS.test(segment) && !UNSAFE_KEYS.has(segment);
}

function assertSafeKeysAndDepth(root) {
  const stack = [{ value: root, depth: 0 }];
  while (stack.length) {
    const { value, depth } = stack.pop();
    if (value === null || typeof value !== 'object') continue;
    if (depth > MAX_JSON_DEPTH) {
      throw new Error('Import JSON nesting exceeds the supported export structure.');
    }
    if (Array.isArray(value)) {
      for (let i = value.length - 1; i >= 0; i -= 1) {
        const child = value[i];
        if (child !== null && typeof child === 'object') {
          stack.push({ value: child, depth: depth + 1 });
        }
      }
    } else {
      for (const key of Object.getOwnPropertyNames(value)) {
        if (UNSAFE_KEYS.has(key)) {
          throw new Error(`Import JSON contains a disallowed property name ("${clip(key)}").`);
        }
        const child = value[key];
        if (child !== null && typeof child === 'object') {
          stack.push({ value: child, depth: depth + 1 });
        }
      }
    }
  }
}

function assertExactKeys(obj, expected, context) {
  const keys = Object.keys(obj);
  for (const key of keys) {
    if (!expected.includes(key)) throw new Error(`${context} contains an unexpected property "${clip(key)}".`);
  }
  for (const key of expected) {
    if (!Object.hasOwn(obj, key)) throw new Error(`${context} is missing the required "${key}" property.`);
  }
}

export function buildQueueExport(state) {
  if (!state || !Array.isArray(state.groups)) throw new Error('No loaded configuration is available to export.');
  const queues = [];
  const omittedReadOnly = [];
  const invalidLabels = [];
  const exportedKeys = new Set();
  let includesUnsaved = false;

  for (const group of state.groups) {
    if (isBuildPrimaryPath(group.path)) continue;
    const label = group.label || group.name || pathKey(group.path);
    const limit = editLimit(group);
    if (limit) {
      omittedReadOnly.push({ label, reason: limit });
      continue;
    }
    if (!Array.isArray(group.path) || group.path.length < 3 || group.path.length > 100
      || !group.path.every(safePathSegment) || !classifyQueuePath(group.path)) {
      omittedReadOnly.push({ label, reason: 'Queue path is outside the portable export format.' });
      continue;
    }
    const key = pathKey(group.path);
    if (exportedKeys.has(key)) {
      omittedReadOnly.push({ label, reason: 'Duplicate queue path omitted from export.' });
      continue;
    }
    if (!validModels(group.models)) {
      invalidLabels.push(label);
      continue;
    }
    exportedKeys.add(key);
    if (isDirty(group)) includesUnsaved = true;
    queues.push({
      path: clone(group.path),
      models: group.models.map(compactModel),
    });
  }

  if (invalidLabels.length) {
    const shown = invalidLabels.slice(0, 5).map(label => clip(label)).join(', ');
    const more = invalidLabels.length > 5 ? ` (+${invalidLabels.length - 5} more)` : '';
    throw new Error(
      `Cannot export while ${invalidLabels.length === 1 ? 'a queue has' : `${invalidLabels.length} queues have`} incomplete or invalid local edits: ${shown}${more}. Fix or reset them first.`,
    );
  }

  const payload = { format: EXPORT_FORMAT, version: EXPORT_VERSION, queues };
  const prettyJson = JSON.stringify(payload, null, 2);
  const compactJson = JSON.stringify(payload);
  const prettyBytes = utf8Bytes(prettyJson);
  const compactBytes = utf8Bytes(compactJson);

  const displayMode = prettyBytes <= MAX_IMPORT_BYTES ? 'pretty' : 'compact';
  const displayJson = displayMode === 'pretty' ? prettyJson : compactJson;
  const exceedsImportLimit = compactBytes > MAX_IMPORT_BYTES || queues.length > MAX_QUEUES;

  let clipboardMode;
  let clipboardText;
  if (prettyJson.length <= GUEST_CLIPBOARD_TEXT_MAX) {
    clipboardMode = 'pretty';
    clipboardText = prettyJson;
  } else if (compactJson.length <= GUEST_CLIPBOARD_TEXT_MAX) {
    clipboardMode = 'compact';
    clipboardText = compactJson;
  } else {
    clipboardMode = 'manual-only';
    clipboardText = null;
  }

  return {
    payload,
    prettyJson,
    compactJson,
    displayJson,
    displayMode,
    exceedsImportLimit,
    queueCount: queues.length,
    includesUnsaved,
    omittedReadOnly,
    clipboardText,
    clipboardMode,
  };
}

export function parseQueueImport(rawText) {
  if (typeof rawText !== 'string') {
    throw new Error('Paste exported queues JSON before previewing.');
  }
  if (rawText.length > MAX_IMPORT_BYTES || utf8Bytes(rawText) > MAX_IMPORT_BYTES) {
    throw new Error('Import JSON exceeds the 256 KiB size limit.');
  }
  if (!rawText.trim()) {
    throw new Error('Paste exported queues JSON before previewing.');
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('Import text is not valid JSON.');
  }

  assertSafeKeysAndDepth(parsed);

  if (!isPlainObject(parsed)) {
    throw new Error('Import JSON must be a top-level object.');
  }
  assertExactKeys(parsed, ['format', 'version', 'queues'], 'Import JSON');

  if (parsed.format !== EXPORT_FORMAT) {
    throw new Error(`Unsupported export format. Expected "${EXPORT_FORMAT}".`);
  }
  if (parsed.version !== EXPORT_VERSION) {
    throw new Error(`Unsupported export version. Expected version ${EXPORT_VERSION}.`);
  }
  if (!Array.isArray(parsed.queues)) {
    throw new Error('Import JSON "queues" must be an array.');
  }
  if (parsed.queues.length > MAX_QUEUES) {
    throw new Error(`Import JSON exceeds the ${MAX_QUEUES}-queue limit.`);
  }

  const seenPaths = new Set();
  const queues = [];

  for (let index = 0; index < parsed.queues.length; index += 1) {
    const entry = parsed.queues[index];
    const entryLabel = `Queue entry #${index + 1}`;
    if (!isPlainObject(entry)) {
      throw new Error(`${entryLabel} must be an object.`);
    }
    assertExactKeys(entry, ['path', 'models'], entryLabel);

    if (!Array.isArray(entry.path) || entry.path.length < 3 || entry.path.length > 100) {
      throw new Error(`${entryLabel} must have a valid queue path array.`);
    }
    for (const segment of entry.path) {
      if (!safePathSegment(segment)) {
        throw new Error(`${entryLabel} contains an invalid or disallowed path segment.`);
      }
    }
    if (entry.path.at(-1) !== 'model') {
      throw new Error(`${entryLabel} path must end with "model".`);
    }

    const pathDisplay = clip(entry.path.join('.'));
    const info = classifyQueuePath(entry.path);
    if (!info) {
      throw new Error(`${entryLabel} path (${pathDisplay}) does not match a supported OMOS queue shape.`);
    }

    const key = pathKey(entry.path);
    if (seenPaths.has(key)) {
      throw new Error(`Import JSON repeats the queue path "${pathDisplay}".`);
    }
    seenPaths.add(key);

    if (!Array.isArray(entry.models) || entry.models.length < 1 || entry.models.length > MAX_POSITIONS) {
      throw new Error(`Queue "${pathDisplay}" must contain 1 to ${MAX_POSITIONS} model positions.`);
    }

    const models = [];
    for (let pos = 0; pos < entry.models.length; pos += 1) {
      const item = entry.models[pos];
      const posLabel = `Queue "${pathDisplay}", position ${pos + 1}`;
      if (!isPlainObject(item)) {
        throw new Error(`${posLabel}: model entry must be an object.`);
      }
      const keys = Object.keys(item);
      for (const k of keys) {
        if (k !== 'id' && k !== 'variant') {
          throw new Error(`${posLabel}: unexpected property "${clip(k)}".`);
        }
      }
      if (!Object.hasOwn(item, 'id') || typeof item.id !== 'string') {
        throw new Error(`${posLabel}: "id" must be a string.`);
      }
      if (item.id.length > MAX_MODEL_ID) {
        throw new Error(`${posLabel}: model ID exceeds the ${MAX_MODEL_ID}-character limit.`);
      }
      if (hasPlaceholder(item.id)) {
        throw new Error(`${posLabel}: placeholders are not allowed in model IDs.`);
      }
      if (!validModelId(item.id)) {
        throw new Error(`${posLabel}: invalid provider/model ID.`);
      }
      let variant = '';
      if (Object.hasOwn(item, 'variant')) {
        if (typeof item.variant !== 'string') {
          throw new Error(`${posLabel}: "variant" must be a string when provided.`);
        }
        if (item.variant.length > MAX_VARIANT) {
          throw new Error(`${posLabel}: variant exceeds the ${MAX_VARIANT}-character limit.`);
        }
        if (hasPlaceholder(item.variant)) {
          throw new Error(`${posLabel}: placeholders are not allowed in variants.`);
        }
        if (!isValidVariant(item.variant)) {
          throw new Error(`${posLabel}: variant is outside the supported single-line bounds.`);
        }
        variant = item.variant;
      }
      models.push({ id: item.id, variant });
    }

    queues.push({ path: [...entry.path], models });
  }

  return { format: EXPORT_FORMAT, version: EXPORT_VERSION, queues };
}

function stageOntoClone(state, updates, primaryCreations) {
  const next = clone(state);

  for (const update of updates) {
    if (!validModels(update.models)) {
      throw new Error(`Invalid model list for ${clip(update.label || update.groupId)}.`);
    }
    replaceModels(next, update.groupId, update.models);
  }

  for (const creation of primaryCreations) {
    if (creation.agent !== 'orchestrator' || !validModels(creation.models)) {
      throw new Error(`Invalid staged Orchestrator override for preset "${clip(creation.preset)}".`);
    }
    const pending = beginPrimaryPick(next, creation.preset, 'orchestrator');
    const slot = next.primarySlots?.find(item => item.preset === creation.preset && item.agent === 'orchestrator');
    if (!pending || !slot) {
      throw new Error(`Preset "${clip(creation.preset)}" no longer qualifies for a staged Orchestrator override.`);
    }
    const id = pathKey(slot.modelPath);
    next.groups.push({
      id,
      path: clone(slot.modelPath),
      name: 'orchestrator',
      label: `preset ${creation.preset} · orchestrator`,
      section: `Preset · ${creation.preset}`,
      kind: 'preset',
      defaultVariant: slot.defaultVariant,
      models: normalizeModels(creation.models),
      original: [],
      readOnlyReason: null,
      primaryCreation: { preset: creation.preset, agent: 'orchestrator', saved: false },
    });
    next.primaryCreations.push({
      preset: creation.preset,
      agent: 'orchestrator',
      models: normalizeModels(creation.models),
    });
    next.draftVersion = 3;
  }

  return next;
}

function evaluateCandidateBounds(next) {
  const nextSnap = snapshot(next);
  const nextPreview = previewBody(nextSnap);
  const combinedCount = nextSnap.changes.length + (nextSnap.primaryCreations?.length || 0);
  const previewJson = JSON.stringify(nextPreview);
  const previewBytes = utf8Bytes(previewJson);
  const previewProxyBytes = utf8Bytes(JSON.stringify({ method: 'POST', path: '/preview', body: previewJson }));

  let transactionLimitReason = null;
  if (combinedCount > MAX_QUEUES) {
    transactionLimitReason = `Staging this import would leave ${combinedCount} total changes, exceeding the ${MAX_QUEUES}-change save limit. Save or reset existing edits first.`;
  } else if (previewJson.length > GUEST_REQUEST_BODY_MAX || previewBytes > MAX_IMPORT_BYTES || previewProxyBytes > HOST_PROXY_BODY_MAX) {
    transactionLimitReason = `Staging this import would exceed the host request size limit (${GUEST_REQUEST_BODY_MAX.toLocaleString('en-US')} characters / 80 KiB). Save or reset existing edits first, or split the import.`;
  }

  const candidateDraft = {
    ...makeDraft(next, DUMMY_DRAFT_ID),
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const draftJson = JSON.stringify(candidateDraft);
  const draftBytes = utf8Bytes(draftJson);
  const draftProxyBytes = utf8Bytes(JSON.stringify({ method: 'POST', path: '/drafts', body: draftJson }));
  return {
    transactionLimitReason,
    exceedsDraftStorageLimit: draftBytes > MAX_DRAFT_BYTES || draftJson.length > GUEST_REQUEST_BODY_MAX || draftProxyBytes > HOST_PROXY_BODY_MAX,
  };
}

export function planQueueImport(state, parsed) {
  if (!state || !Array.isArray(state.groups)) throw new Error('No loaded configuration is available for import.');
  if (!parsed || !Array.isArray(parsed.queues)) throw new Error('Parsed import payload is missing queues.');

  const editableGroups = state.groups.filter(group => !isBuildPrimaryPath(group.path));
  const byPathKey = new Map();
  const byPresetAgent = new Map();

  for (const group of editableGroups) {
    byPathKey.set(pathKey(group.path), group);
    const info = classifyQueuePath(group.path);
    if (info?.kind === 'preset') {
      const logicalKey = `${info.preset}\u0000${info.agent}`;
      const list = byPresetAgent.get(logicalKey) || [];
      list.push(group);
      byPresetAgent.set(logicalKey, list);
    }
  }

  // Pass 1: reserve exact group and exact primary-slot matches before allowing any layout fallback.
  const exactGroupMatch = new Map();
  const reservedGroupIds = new Set();
  const exactSlotMatch = new Map();
  const reservedPrimaryPresets = new Set();

  for (let i = 0; i < parsed.queues.length; i += 1) {
    const entry = parsed.queues[i];
    if (isBuildPrimaryPath(entry.path)) continue;
    const key = pathKey(entry.path);
    const exactGroup = byPathKey.get(key);
    if (exactGroup) {
      exactGroupMatch.set(i, exactGroup);
      reservedGroupIds.add(exactGroup.id);
      continue;
    }
    const info = classifyQueuePath(entry.path);
    if (info?.kind === 'preset' && info.agent === 'orchestrator') {
      const slot = state.primarySlots?.find(item => item.preset === info.preset && item.agent === 'orchestrator');
      if (slot?.canCreate && slot.modelPath && pathKey(slot.modelPath) === key) {
        exactSlotMatch.set(i, slot);
        reservedPrimaryPresets.add(info.preset);
      }
    }
  }

  const updates = [];
  const primaryCreations = [];
  const unchanged = [];
  const skipped = [];
  const matchedGroupIds = new Set();
  const plannedPrimaryPresets = new Set();
  let stagedPrimaryCount = state.primaryCreations?.length ?? 0;

  // Pass 2: resolve exact matches and unambiguous fallbacks to unreserved targets only.
  for (let i = 0; i < parsed.queues.length; i += 1) {
    const entry = parsed.queues[i];
    const info = classifyQueuePath(entry.path);
    const fallbackLabel = info?.label || entry.path.join('.');

    if (isBuildPrimaryPath(entry.path)) {
      skipped.push({ path: clone(entry.path), label: fallbackLabel, reason: BUILD_SKIP_REASON });
      continue;
    }

    let group = exactGroupMatch.get(i) || null;
    if (!group && info?.kind === 'preset') {
      const candidates = byPresetAgent.get(`${info.preset}\u0000${info.agent}`) || [];
      if (candidates.length === 1) {
        if (reservedGroupIds.has(candidates[0].id)) {
          skipped.push({
            path: clone(entry.path),
            label: fallbackLabel,
            reason: 'Queue was already matched by an exact path in this import.',
          });
          continue;
        }
        group = candidates[0];
      } else if (candidates.length > 1) {
        skipped.push({
          path: clone(entry.path),
          label: fallbackLabel,
          reason: 'Preset defines both flat and structured queues for this agent; layout match is ambiguous.',
        });
        continue;
      }
    }

    if (group) {
      if (matchedGroupIds.has(group.id)) {
        skipped.push({
          path: clone(entry.path),
          label: group.label || fallbackLabel,
          reason: 'Queue was already matched by another import entry.',
        });
        continue;
      }
      matchedGroupIds.add(group.id);

      const limit = editLimit(group);
      if (limit) {
        skipped.push({ path: clone(group.path), label: group.label || fallbackLabel, reason: limit });
        continue;
      }

      if (sameModels(group.models, entry.models)) {
        unchanged.push({
          groupId: group.id,
          path: clone(group.path),
          label: group.label || fallbackLabel,
          count: group.models.length,
        });
        continue;
      }

      updates.push({
        groupId: group.id,
        path: clone(group.path),
        label: group.label || fallbackLabel,
        beforeCount: group.models.length,
        afterCount: entry.models.length,
        beforeModels: normalizeModels(group.models),
        models: normalizeModels(entry.models),
        overwritesDirty: isDirty(group),
      });
      continue;
    }

    if (info?.kind === 'preset' && info.agent === 'orchestrator') {
      const exactSlot = exactSlotMatch.get(i);
      if (!exactSlot && reservedPrimaryPresets.has(info.preset)) {
        skipped.push({
          path: clone(entry.path),
          label: fallbackLabel,
          reason: 'Preset Orchestrator override was already matched by an exact path in this import.',
        });
        continue;
      }
      const slot = exactSlot || state.primarySlots?.find(item => item.preset === info.preset && item.agent === 'orchestrator');
      if (plannedPrimaryPresets.has(info.preset)) {
        skipped.push({
          path: clone(entry.path),
          label: fallbackLabel,
          reason: 'Preset Orchestrator override was already matched by another import entry.',
        });
        continue;
      }
      if (slot?.canCreate && stagedPrimaryCount >= MAX_PRIMARY_CREATIONS) {
        skipped.push({
          path: clone(entry.path),
          label: fallbackLabel,
          reason: `Reached the ${MAX_PRIMARY_CREATIONS} staged Orchestrator override limit.`,
        });
        continue;
      }
      if (slot?.canCreate && beginPrimaryPick(state, info.preset, 'orchestrator')) {
        stagedPrimaryCount += 1;
        plannedPrimaryPresets.add(info.preset);
        primaryCreations.push({
          preset: info.preset,
          agent: 'orchestrator',
          path: clone(slot.modelPath),
          label: `preset ${info.preset} · orchestrator`,
          afterCount: entry.models.length,
          models: normalizeModels(entry.models),
        });
        continue;
      }
      skipped.push({
        path: clone(entry.path),
        label: fallbackLabel,
        reason: slot?.blockedReason || 'Preset or queue does not exist in this file.',
      });
      continue;
    }

    skipped.push({
      path: clone(entry.path),
      label: fallbackLabel,
      reason: 'Queue does not exist in this file (no new queues or presets are created).',
    });
  }

  const overwrittenDirtyCount = updates.filter(item => item.overwritesDirty).length;
  const applicableCount = updates.length + primaryCreations.length;
  let transactionLimitReason = null;
  let exceedsDraftStorageLimit = false;

  if (applicableCount > 0) {
    const candidate = stageOntoClone(state, updates, primaryCreations);
    ({ transactionLimitReason, exceedsDraftStorageLimit } = evaluateCandidateBounds(candidate));
  }

  return {
    revision: state.revision,
    baseHash: state.baseHash,
    generation: state.target.generation,
    updates,
    primaryCreations,
    unchanged,
    skipped,
    overwrittenDirtyCount,
    applicableCount,
    transactionLimitReason,
    exceedsDraftStorageLimit,
  };
}

export function applyQueueImport(state, plan) {
  if (!state || !plan) throw new Error('Import preview is unavailable.');
  if (state.unknown || state.pendingCommit || state.conflict) {
    throw new Error('Resolve the current save or file conflict before staging imported queues.');
  }
  if (state.revision !== plan.revision || state.baseHash !== plan.baseHash || state.target.generation !== plan.generation) {
    throw new Error('The draft or target file changed while previewing this import. Preview the import again.');
  }
  if (plan.transactionLimitReason) {
    throw new Error(plan.transactionLimitReason);
  }
  if (!plan.updates.length && !plan.primaryCreations.length) {
    return { updatedCount: 0, primaryCreatedCount: 0 };
  }

  const next = stageOntoClone(state, plan.updates, plan.primaryCreations);

  if (!validateDraftChanges(next)) {
    throw new Error('The staged import did not pass validation. Your current draft is unchanged.');
  }

  const bounds = evaluateCandidateBounds(next);
  if (bounds.transactionLimitReason) {
    throw new Error(bounds.transactionLimitReason);
  }

  next.revision = state.revision;
  Object.assign(state, next);
  touch(state);

  return {
    updatedCount: plan.updates.length,
    primaryCreatedCount: plan.primaryCreations.length,
  };
}
