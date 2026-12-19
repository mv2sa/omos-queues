// Settings are the explicit seam between the page and one OMOS JSONC file. They
// are validated as shapes only: an explicit path that does not exist is still a
// valid setting, never a reason to fall back to another file or executable.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ServiceError, badRequest } from './errors.js';
import { readJsonStore, writeJsonStore } from './store.js';

export const DEFAULT_CONFIG_NAME = 'oh-my-opencode-slim';

const SETTINGS_KEYS = ['configFile', 'opencodeBin', 'modelCwd', 'opencodeConfigDir'];
export const NATIVE_SETTING_FIELD_MAP = Object.freeze({
  'config-path': 'configFile',
  'opencode-binary': 'opencodeBin',
  'server-cwd': 'modelCwd',
  'opencode-config-dir': 'opencodeConfigDir',
});
export const NATIVE_PREFER_HOST_PICKER_KEY = 'prefer-host-picker';
const EXECUTABLE_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const MAX_PATH = 4096;

export function defaultSettings(env = process.env) {
  const home = env.HOME || os.homedir();
  const xdg = typeof env.XDG_CONFIG_HOME === 'string' && path.isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : '';
  const base = path.join(xdg || path.join(home, '.config'), 'opencode');
  const jsonc = path.join(base, `${DEFAULT_CONFIG_NAME}.jsonc`);
  const json = path.join(base, `${DEFAULT_CONFIG_NAME}.json`);
  // JSONC wins when both exist; the standard JSONC path is displayed if neither does.
  const configFile = fs.existsSync(jsonc) ? jsonc : (fs.existsSync(json) ? json : jsonc);
  return { configFile, opencodeBin: 'opencode', modelCwd: home, opencodeConfigDir: '' };
}

export function hasCustomModelContext(settings, env = process.env) {
  if (!settings || typeof settings !== 'object') return false;
  const defaults = defaultSettings(env);
  const normalizeDir = value => (typeof value === 'string' && value ? path.resolve(value) : '');
  return settings.opencodeBin !== defaults.opencodeBin
    || Boolean(settings.opencodeConfigDir)
    || normalizeDir(settings.modelCwd) !== normalizeDir(defaults.modelCwd);
}

function requireString(value, field) {
  if (typeof value !== 'string') throw badRequest(`settings.${field} must be a string.`, 'INVALID_SETTINGS');
  if (value.length > MAX_PATH || /[\r\n\0]/.test(value)) {
    throw badRequest(`settings.${field} contains unsupported characters.`, 'INVALID_SETTINGS');
  }
  return value;
}

export function validateSettings(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw badRequest('Settings must be an object with configFile, opencodeBin, modelCwd and opencodeConfigDir.', 'INVALID_SETTINGS');
  }
  const keys = Object.keys(input);
  const unknown = keys.filter(key => !SETTINGS_KEYS.includes(key));
  if (unknown.length) {
    throw badRequest(`Unknown settings fields: ${unknown.slice(0, 5).join(', ')}.`, 'INVALID_SETTINGS');
  }
  for (const key of SETTINGS_KEYS) {
    if (!Object.hasOwn(input, key)) {
      throw badRequest(`settings.${key} is required.`, 'INVALID_SETTINGS');
    }
  }
  const configFile = requireString(input.configFile, 'configFile');
  if (!path.isAbsolute(configFile)) {
    throw badRequest('settings.configFile must be an absolute path.', 'INVALID_SETTINGS');
  }
  const opencodeBin = requireString(input.opencodeBin, 'opencodeBin');
  if (!opencodeBin) throw badRequest('settings.opencodeBin is required.', 'INVALID_SETTINGS');
  if (!path.isAbsolute(opencodeBin) && !EXECUTABLE_NAME.test(opencodeBin)) {
    throw badRequest('settings.opencodeBin must be an executable name or an absolute path.', 'INVALID_SETTINGS');
  }
  const modelCwd = requireString(input.modelCwd, 'modelCwd');
  if (!path.isAbsolute(modelCwd)) {
    throw badRequest('settings.modelCwd must be an absolute path.', 'INVALID_SETTINGS');
  }
  const opencodeConfigDir = requireString(input.opencodeConfigDir, 'opencodeConfigDir');
  if (opencodeConfigDir && !path.isAbsolute(opencodeConfigDir)) {
    throw badRequest('settings.opencodeConfigDir must be an absolute path or empty.', 'INVALID_SETTINGS');
  }
  return { configFile, opencodeBin, modelCwd, opencodeConfigDir };
}

export function parseNativeSettings(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const overrides = {};
  const overriddenFields = [];
  for (const [nativeKey, localKey] of Object.entries(NATIVE_SETTING_FIELD_MAP)) {
    const value = typeof source[nativeKey] === 'string' ? source[nativeKey].trim() : '';
    if (value.length > 0) {
      overrides[localKey] = value;
      overriddenFields.push(localKey);
    }
  }
  const preferHostPicker = source[NATIVE_PREFER_HOST_PICKER_KEY] === 'true';
  const coreKey = JSON.stringify([
    overrides.configFile ?? '',
    overrides.opencodeBin ?? '',
    overrides.modelCwd ?? '',
    overrides.opencodeConfigDir ?? '',
  ]);
  return {
    overrides,
    overriddenFields,
    hasCoreOverrides: overriddenFields.length > 0,
    preferHostPicker,
    coreKey,
  };
}

export function mergeNativeSettings(baseSettings, nativeParsed) {
  const parsed = nativeParsed ?? parseNativeSettings(null);
  if (!parsed.hasCoreOverrides) return { ...baseSettings };
  try {
    return validateSettings({ ...baseSettings, ...parsed.overrides });
  } catch (error) {
    throw new ServiceError(
      400,
      'INVALID_NATIVE_SETTINGS',
      `Invalid OpenChamber extension setting: ${error?.message ?? 'Check OMOS queues Extension Settings.'}`,
    );
  }
}

function corruptSettings() {
  return new ServiceError(
    500,
    'SETTINGS_CORRUPT',
    'Saved service settings could not be read. Fix or remove settings.json in the extension data folder.',
  );
}

// Loads lazily so /health never touches settings, the target file or the CLI.
export function createSettingsStore({ dataDir, env = process.env } = {}) {
  const file = path.join(dataDir, 'settings.json');
  let cached = null;
  let effectiveSettings = null;
  let effectiveGeneration = null;
  let lastNativeCoreKey = null;
  let nativePreferHostPicker = false;
  let nativeOverriddenFields = [];

  function persist(state) {
    const record = {
      version: 1,
      generation: state.generation,
      settings: state.explicit ? state.settings : null,
    };
    writeJsonStore(file, record);
  }

  function parseStored(record) {
    // An existing record must have the exact persisted shape. A partial record
    // ({}, {version:1}) is corrupt, never a silent fallback to defaults.
    if (typeof record !== 'object' || Array.isArray(record)) throw corruptSettings();
    const keys = Object.keys(record);
    if (keys.some(key => !['version', 'generation', 'settings'].includes(key))) throw corruptSettings();
    if (record.version !== 1) throw corruptSettings();
    if (typeof record.generation !== 'string' || !record.generation.length || record.generation.length > 200) {
      throw corruptSettings();
    }
    if (!Object.hasOwn(record, 'settings')) throw corruptSettings();
    if (record.settings !== null) {
      let settings;
      try {
        settings = validateSettings(record.settings);
      } catch {
        throw corruptSettings();
      }
      return { settings, explicit: true, generation: record.generation };
    }
    return { settings: defaultSettings(env), explicit: false, generation: record.generation };
  }

  function load() {
    if (cached) return cached;
    let record;
    try {
      record = readJsonStore(file, null);
    } catch {
      throw corruptSettings();
    }
    if (record === null) {
      // A genuinely missing record starts from discovery.
      cached = { settings: defaultSettings(env), explicit: false, generation: randomUUID() };
      // Persist only the opaque generation, so discovery stays fresh on the next
      // start while the model cache keeps a stable scope. Failure is not fatal.
      try { persist(cached); } catch { /* settings stay usable in memory */ }
    } else {
      cached = parseStored(record);
    }
    return cached;
  }

  // Non-mutating read for automatic background probes (/status): never writes
  // settings.json and never freezes default-file discovery before the editor opens.
  // Once initialized by get()/update(), stay aligned with the active cached target.
  function peek(rawNativeSettings = null) {
    const parsedNative = rawNativeSettings ? parseNativeSettings(rawNativeSettings) : null;
    if (cached) {
      const base = cached.settings;
      const merged = parsedNative ? mergeNativeSettings(base, parsedNative) : { ...(effectiveSettings ?? base) };
      return {
        settings: merged,
        generation: effectiveGeneration ?? cached.generation,
        explicit: cached.explicit || Boolean(parsedNative?.hasCoreOverrides),
        customModelContext: hasCustomModelContext(merged, env),
        preferHostPicker: parsedNative ? parsedNative.preferHostPicker : nativePreferHostPicker,
        hostManagedFields: parsedNative ? [...parsedNative.overriddenFields] : [...nativeOverriddenFields],
      };
    }
    let record;
    try {
      record = readJsonStore(file, null);
    } catch {
      throw corruptSettings();
    }
    const parsed = record === null ? null : parseStored(record);
    const base = parsed ? parsed.settings : defaultSettings(env);
    const explicit = parsed ? parsed.explicit : false;
    const generation = parsed ? parsed.generation : null;
    const merged = parsedNative ? mergeNativeSettings(base, parsedNative) : { ...base };
    return {
      settings: merged,
      generation,
      explicit: explicit || Boolean(parsedNative?.hasCoreOverrides),
      customModelContext: hasCustomModelContext(merged, env),
      preferHostPicker: parsedNative ? parsedNative.preferHostPicker : false,
      hostManagedFields: parsedNative ? [...parsedNative.overriddenFields] : [],
    };
  }

  function currentView(state, changed = false) {
    const active = effectiveSettings ?? state.settings;
    const generation = effectiveGeneration ?? state.generation;
    return {
      changed,
      settings: { ...active },
      localSettings: { ...state.settings },
      generation,
      explicit: state.explicit || nativeOverriddenFields.length > 0,
      customModelContext: hasCustomModelContext(active, env),
      preferHostPicker: nativePreferHostPicker,
      hostManagedFields: [...nativeOverriddenFields],
    };
  }

  return {
    peek,
    get() {
      const state = load();
      return currentView(state, false);
    },
    syncHostSettings(rawNativeSettings) {
      const state = load();
      const parsed = parseNativeSettings(rawNativeSettings);
      const previousSettings = effectiveSettings ?? state.settings;
      if (effectiveGeneration === null) effectiveGeneration = state.generation;
      if (effectiveSettings === null) effectiveSettings = { ...state.settings };
      nativePreferHostPicker = parsed.preferHostPicker;
      let merged;
      try {
        merged = mergeNativeSettings(state.settings, parsed);
      } catch (error) {
        if (lastNativeCoreKey !== null && lastNativeCoreKey !== parsed.coreKey) {
          effectiveGeneration = randomUUID();
        }
        lastNativeCoreKey = parsed.coreKey;
        nativeOverriddenFields = [...parsed.overriddenFields];
        throw error;
      }
      const changed = JSON.stringify(merged) !== JSON.stringify(previousSettings);
      lastNativeCoreKey = parsed.coreKey;
      nativeOverriddenFields = [...parsed.overriddenFields];
      effectiveSettings = merged;
      if (changed) {
        effectiveGeneration = randomUUID();
      }
      return currentView(state, changed);
    },
    update(input) {
      const next = validateSettings(input);
      const generation = randomUUID();
      const state = { settings: next, explicit: true, generation };
      try {
        persist(state);
      } catch {
        throw new ServiceError(
          500,
          'SETTINGS_NOT_SAVED',
          'The new settings could not be saved in the extension data folder. Nothing changed.',
        );
      }
      cached = state;
      effectiveSettings = { ...next };
      effectiveGeneration = generation;
      lastNativeCoreKey = null;
      nativeOverriddenFields = [];
      return currentView(state, true);
    },
  };
}
