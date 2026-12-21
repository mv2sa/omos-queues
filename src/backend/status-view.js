// Zero-iframe Work Status view builder, locale timestamp formatter, and
// configuration readiness mapper. Outputs are strictly bounded generic
// summaries: never include raw config text, preset names, prompts, local file
// paths, model IDs, or secrets.
import fs from 'node:fs';
import { isOpenChamberLocale } from '@openchamber/sdk';
import { readConfigDocument } from './config.js';
import { ServiceError } from './errors.js';

const MAX_SUMMARY = 60;
const MAX_VALUE = 80;
const MAX_TOOLTIP = 200;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

const NEEDS_CONFIG_MESSAGES = Object.freeze({
  CONFIG_MISSING: 'OMOS configuration file is missing. Open OMOS queues Settings to select the global JSONC or JSON file.',
  CONFIG_UNREADABLE: 'OMOS configuration file could not be read. Check file permissions or OMOS queues Settings.',
  CONFIG_INVALID: 'OMOS configuration file is not valid JSONC. Fix the file or choose another in Settings.',
  CONFIG_DUPLICATE_KEYS: 'OMOS configuration file has duplicate keys. Fix the file before editing.',
  CONFIG_TOO_LARGE: 'OMOS configuration file exceeds the 2 MiB editing limit.',
  SETTINGS_CORRUPT: 'Saved OMOS queues settings could not be read. Fix or remove settings.json in the extension data folder.',
  INVALID_NATIVE_SETTINGS: 'OMOS queues Extension Settings contain an invalid path or executable. Check Settings -> Extensions -> OMOS queues.',
  NATIVE_SETTINGS_UNAVAILABLE: 'OpenChamber extension settings could not be verified. Retry once the host connection recovers.',
});

const STATUS_ERROR_LABELS = Object.freeze({
  CONFIG_MISSING: { value: 'Missing', dot: 'warning', tone: 'warning', summary: 'OMOS · Config missing',
    hint: 'Open OMOS queues Settings to select an existing global JSONC or JSON file.' },
  CONFIG_UNREADABLE: { value: 'Unreadable', dot: 'error', tone: 'error', summary: 'OMOS · Config error',
    hint: 'Check permissions on the configured global OMOS file or update Settings.' },
  CONFIG_INVALID: { value: 'Invalid JSONC', dot: 'error', tone: 'error', summary: 'OMOS · Config error',
    hint: 'Fix syntax errors in the global OMOS file or choose another file in Settings.' },
  CONFIG_DUPLICATE_KEYS: { value: 'Duplicate keys', dot: 'error', tone: 'error', summary: 'OMOS · Config error',
    hint: 'Remove duplicate object keys in the global OMOS file before editing.' },
  CONFIG_TOO_LARGE: { value: 'Too large', dot: 'error', tone: 'error', summary: 'OMOS · Config error',
    hint: 'The configured global OMOS file exceeds the 2 MiB editing limit.' },
  SETTINGS_CORRUPT: { value: 'Settings error', dot: 'error', tone: 'error', summary: 'OMOS · Config error',
    hint: 'Saved extension settings are unreadable. Fix or remove settings.json in the service data folder.' },
  INVALID_NATIVE_SETTINGS: { value: 'Invalid settings', dot: 'error', tone: 'error', summary: 'OMOS · Settings error',
    hint: 'Check paths and executable in OpenChamber Extension Settings for OMOS queues.' },
  NATIVE_SETTINGS_UNAVAILABLE: { value: 'Settings unavailable', dot: 'error', tone: 'error', summary: 'OMOS · Settings error',
    hint: 'OpenChamber extension settings could not be verified. Retry once the host connection recovers.' },
});

export function needsConfigurationMessage(error) {
  const code = error?.code;
  return typeof code === 'string' && Object.hasOwn(NEEDS_CONFIG_MESSAGES, code)
    ? NEEDS_CONFIG_MESSAGES[code]
    : null;
}

export function normalizeLocale(locale) {
  if (typeof locale !== 'string') return 'en';
  const trimmed = locale.trim();
  if (!trimmed || !isOpenChamberLocale(trimmed)) return 'en';
  try {
    return Intl.getCanonicalLocales(trimmed)[0] ?? 'en';
  } catch {
    return 'en';
  }
}

export function formatStatusTimestamp(value, locale = 'en') {
  if (value === null || value === undefined) return '';
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const tag = normalizeLocale(locale);
  try {
    return new Intl.DateTimeFormat(tag, { dateStyle: 'short', timeStyle: 'short' }).format(date);
  } catch {
    return new Intl.DateTimeFormat('en', { dateStyle: 'short', timeStyle: 'short' }).format(date);
  }
}

/**
 * Stateless read-only probe of the configured global OMOS file for Work Status.
 * Never mutates targetResolver, never spawns a CLI child, and returns counts
 * and generic active-status booleans only (never user-authored config text).
 */
export function probeConfigForStatus(settings) {
  let canonical;
  try {
    canonical = fs.realpathSync(settings.configFile);
  } catch {
    throw new ServiceError(404, 'CONFIG_MISSING',
      'The selected config file is missing. Choose a config file in Settings.');
  }
  const document = readConfigDocument({ path: canonical, logicalPath: settings.configFile });
  const presets = isObject(document.config.presets)
    ? Object.entries(document.config.presets).filter(([, value]) => isObject(value))
    : [];
  const rawActive = typeof document.config.preset === 'string' ? document.config.preset : '';
  const hasNamedActive = rawActive.length > 0;
  const activeExists = hasNamedActive && isObject(document.config.presets)
    && Object.hasOwn(document.config.presets, rawActive)
    && isObject(document.config.presets[rawActive]);
  return {
    targetPath: canonical,
    presetCount: presets.length,
    activePresetSet: activeExists,
    activePresetMissing: hasNamedActive && !activeExists,
    queueCount: document.groups.length,
  };
}

function clampSummary(text) {
  const clean = String(text || 'OMOS · Ready').trim();
  return clean.length <= MAX_SUMMARY ? clean : clean.slice(0, MAX_SUMMARY).trim();
}

function latestTimestamp(list) {
  let best = null;
  for (const item of list) {
    if (item?.updatedAt === undefined || item?.updatedAt === null) continue;
    const ms = Date.parse(item.updatedAt);
    if (Number.isFinite(ms) && (best === null || ms > best)) best = ms;
  }
  return best;
}

export function buildStatusView({
  configResult = null,
  configError = null,
  draftsList = null,
  draftsError = null,
  locale = 'en',
  checkedAt = null,
} = {}) {
  const rows = [];
  let summary = 'OMOS · Ready';

  if (configResult) {
    rows.push({
      kind: 'line',
      id: 'config',
      label: 'Config',
      dot: 'success',
      value: 'Ready',
      valueTone: 'success',
    });

    const presetNoun = configResult.presetCount === 1 ? 'preset' : 'presets';
    const queueNoun = configResult.queueCount === 1 ? 'queue' : 'queues';
    const presetRow = {
      kind: 'line',
      id: 'presets',
      label: 'Presets',
      value: `${configResult.presetCount} ${presetNoun} · ${configResult.queueCount} ${queueNoun}`,
    };
    if (configResult.activePresetSet) {
      presetRow.badge = { label: 'Active set', tone: 'info' };
    } else if (configResult.activePresetMissing) {
      presetRow.badge = { label: 'Active missing', tone: 'warning' };
    } else if (configResult.presetCount === 0 && configResult.queueCount === 0) {
      presetRow.valueTone = 'muted';
    }
    rows.push(presetRow);
  } else {
    const code = configError?.code;
    const info = (typeof code === 'string' && Object.hasOwn(STATUS_ERROR_LABELS, code))
      ? STATUS_ERROR_LABELS[code]
      : {
          value: 'Needs attention',
          dot: 'error',
          tone: 'error',
          summary: 'OMOS · Config error',
          hint: 'Open OMOS queues Settings to verify the global OMOS configuration file.',
        };
    rows.push({
      kind: 'line',
      id: 'config',
      label: 'Config',
      dot: info.dot,
      value: info.value,
      valueTone: info.tone,
    });
    summary = info.summary;
  }

  let matchingDrafts = [];
  let totalDrafts = 0;
  if (draftsError) {
    rows.push({
      kind: 'line',
      id: 'drafts',
      label: 'Drafts',
      dot: 'error',
      value: 'Unreadable',
      valueTone: 'error',
    });
    if (configResult) summary = 'OMOS · Draft error';
  } else {
    const list = Array.isArray(draftsList) ? draftsList : [];
    totalDrafts = list.length;
    if (configResult?.targetPath) {
      matchingDrafts = list.filter(draft => draft?.targetPath === configResult.targetPath);
    }
    const otherDrafts = totalDrafts - matchingDrafts.length;
    if (totalDrafts === 0) {
      rows.push({
        kind: 'line',
        id: 'drafts',
        label: 'Drafts',
        value: 'None',
        valueTone: 'muted',
      });
    } else if (matchingDrafts.length > 0) {
      const draftRow = {
        kind: 'line',
        id: 'drafts',
        label: 'Drafts',
        dot: 'warning',
        value: `${matchingDrafts.length} pending`,
        valueTone: 'warning',
      };
      if (otherDrafts > 0) {
        draftRow.badge = { label: `+${otherDrafts} other`, tone: 'muted' };
      }
      const latest = latestTimestamp(matchingDrafts);
      const formattedLatest = latest !== null ? formatStatusTimestamp(latest, locale) : '';
      if (formattedLatest) {
        draftRow.tooltip = `Latest draft updated ${formattedLatest}`.slice(0, MAX_TOOLTIP);
      }
      rows.push(draftRow);
      if (configResult) summary = 'OMOS · Draft pending';
    } else {
      const draftRow = {
        kind: 'line',
        id: 'drafts',
        label: 'Drafts',
        dot: 'info',
        value: `${totalDrafts} stored`,
        valueTone: 'info',
      };
      const latest = latestTimestamp(list);
      const formattedLatest = latest !== null ? formatStatusTimestamp(latest, locale) : '';
      if (formattedLatest) {
        draftRow.tooltip = `Latest draft updated ${formattedLatest}`.slice(0, MAX_TOOLTIP);
      }
      rows.push(draftRow);
      if (configResult) summary = 'OMOS · Drafts stored';
    }
  }

  if (checkedAt !== null) {
    const formattedChecked = formatStatusTimestamp(checkedAt, locale).slice(0, MAX_VALUE);
    if (formattedChecked) {
      rows.push({
        kind: 'line',
        id: 'checked',
        label: 'Checked',
        value: formattedChecked,
        valueTone: 'muted',
      });
    }
  }

  if (!configResult) {
    const code = configError?.code;
    const info = (typeof code === 'string' && Object.hasOwn(STATUS_ERROR_LABELS, code))
      ? STATUS_ERROR_LABELS[code]
      : null;
    rows.push({
      kind: 'note',
      id: 'config-hint',
      text: info?.hint ?? 'Open OMOS queues Settings to verify the global OMOS configuration file.',
      tone: info?.dot === 'warning' ? 'warning' : 'error',
    });
  }

  return {
    rows,
    controls: [{ kind: 'button', id: 'refresh', label: 'Refresh' }],
    summary: clampSummary(summary),
  };
}
