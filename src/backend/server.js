// Host-managed loopback service. Every route is bearer-authenticated, JSON-only
// and no-store; handlers stay short and never wait on the model CLI.
import http from 'node:http';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';
import {
  OPENCHAMBER_HOST_CALLBACK_URL_ENV,
  OPENCHAMBER_LOCALE_ENV,
  OPENCHAMBER_LOCALE_HEADER,
  SERVICE_STATUS_MESSAGE_MAX,
  ServiceHostError,
  createServiceHost,
  isOpenChamberLocale,
} from '@openchamber/sdk';
import { createSettingsStore } from './settings.js';
import { ensurePrivateDir } from './store.js';
import {
  MAX_CHANGED_PATHS,
  createTargetResolver,
  hashText,
  prepareConfigEdit,
  readConfigDocument,
} from './config.js';
import { renderModelValueDiffs } from './diff.js';
import { createPreviewCache } from './previews.js';
import { commitConfig } from './commit.js';
import { createCatalog } from './catalog.js';
import { createDraftStore } from './drafts.js';
import { createFavoritesSourceStore } from './favorites-source.js';
import { createMarketplaceSourceStore } from './marketplace-source.js';
import { describeMarketplaceConfig } from './marketplace-config.js';
import { describePrimarySlots } from './primary-slots.js';
import { buildStatusView, needsConfigurationMessage, probeConfigForStatus } from './status-view.js';
import { ServiceError, badRequest, notFound, toPublicError, unauthorized } from './errors.js';

export const VERSION = '0.3.7';
const MAX_BODY_BYTES = 256 * 1024;
const MAX_RESPONSE_BYTES = 8_000_000;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function scopeKey(settings, generation) {
  return createHash('sha256')
    .update(JSON.stringify([generation, settings.opencodeBin, settings.modelCwd, settings.opencodeConfigDir]))
    .digest('hex');
}

function targetView(target, generation) {
  return { path: target.path, logicalPath: target.logicalPath, generation };
}

function authorized(header, token) {
  if (!token || typeof header !== 'string') return false;
  const expected = Buffer.from(`Bearer ${token}`, 'utf8');
  const actual = Buffer.from(header, 'utf8');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function sendJson(response, status, body) {
  if (response.headersSent) {
    response.end();
    return;
  }
  const payload = JSON.stringify(body);
  const bytes = Buffer.byteLength(payload, 'utf8');
  if (bytes > MAX_RESPONSE_BYTES) {
    const fallback = JSON.stringify({
      error: { code: 'RESPONSE_TOO_LARGE', message: 'The response exceeds the 8 MB service limit.' },
    });
    response.writeHead(500, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(fallback);
    return;
  }
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(payload);
}

function readJsonBody(request) {
  const type = request.headers['content-type'];
  if (typeof type !== 'string' || !/^application\/json\b/i.test(type)) {
    throw new ServiceError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Use Content-Type: application/json.');
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    let settled = false;
    request.on('data', chunk => {
      if (settled) return;
      length += chunk.length;
      if (length > MAX_BODY_BYTES) {
        settled = true;
        reject(new ServiceError(413, 'BODY_TOO_LARGE', 'The request body is larger than 256 KiB.'));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (settled) return;
      settled = true;
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        reject(badRequest('The request body is not valid JSON.', 'BAD_JSON'));
        return;
      }
      if (!isObject(body)) {
        reject(badRequest('The request body must be a JSON object.', 'BAD_JSON'));
        return;
      }
      resolve(body);
    });
    request.on('error', () => {
      if (settled) return;
      settled = true;
      reject(badRequest('The request body could not be read.', 'BAD_JSON'));
    });
  });
}

function requireKeys(body, allowed) {
  const unknown = Object.keys(body).filter(key => !allowed.includes(key));
  if (unknown.length) {
    throw badRequest(`Unknown fields: ${unknown.slice(0, 5).join(', ')}.`, 'UNKNOWN_FIELD');
  }
}

function requireNoQuery(url, label = 'This endpoint') {
  if ([...url.searchParams.keys()].length) {
    throw badRequest(`${label} does not accept query fields.`, 'INVALID_QUERY');
  }
}

function requireString(body, key) {
  if (typeof body[key] !== 'string' || !body[key].length) {
    throw badRequest(`${key} must be a non-empty string.`, 'INVALID_REQUEST');
  }
  return body[key];
}

export function createServiceServer({
  env = process.env,
  now = Date.now,
  commitHooks,
  execFileImpl,
  serviceHost: providedServiceHost,
  createMarketplaceSourceStoreImpl = createMarketplaceSourceStore,
  describeMarketplaceConfigImpl = describeMarketplaceConfig,
  describePrimarySlotsImpl = describePrimarySlots,
  logger = message => { console.error(message); },
} = {}) {
  // Fail closed on a missing or unsafe data directory; never fall back to a
  // shared temp path. The host always supplies an absolute per-extension folder.
  const dataDir = env.OPENCHAMBER_SERVICE_DATA_DIR;
  if (typeof dataDir !== 'string' || !dataDir || !path.isAbsolute(dataDir)) {
    throw new Error('OPENCHAMBER_SERVICE_DATA_DIR must be an absolute path.');
  }
  ensurePrivateDir(dataDir);
  const token = typeof env.OPENCHAMBER_SERVICE_TOKEN === 'string' ? env.OPENCHAMBER_SERVICE_TOKEN : '';
  const serviceHost = providedServiceHost !== undefined
    ? providedServiceHost
    : (env[OPENCHAMBER_HOST_CALLBACK_URL_ENV] && token ? createServiceHost({ env }) : null);
  let hostPushSupported = Boolean(serviceHost);
  let closed = false;
  let desiredNeedsConfiguration;
  let hasDesiredNeedsConfiguration = false;
  let acknowledgedNeedsConfiguration;
  let needsConfigurationInFlight = false;

  async function flushNeedsConfiguration() {
    if (needsConfigurationInFlight) return;
    needsConfigurationInFlight = true;
    try {
      while (!closed && hasDesiredNeedsConfiguration && desiredNeedsConfiguration !== acknowledgedNeedsConfiguration) {
        const target = desiredNeedsConfiguration;
        try {
          await serviceHost.needsConfiguration(target);
          acknowledgedNeedsConfiguration = target;
        } catch {
          // Leave acknowledgedNeedsConfiguration unchanged so a later check retries.
          break;
        }
      }
    } finally {
      needsConfigurationInFlight = false;
    }
  }

  function reportNeedsConfiguration(message) {
    if (closed || !serviceHost || typeof serviceHost.needsConfiguration !== 'function') return;
    const next = typeof message === 'string' && message.trim()
      ? message.trim().slice(0, SERVICE_STATUS_MESSAGE_MAX)
      : null;
    desiredNeedsConfiguration = next;
    hasDesiredNeedsConfiguration = true;
    if (!needsConfigurationInFlight && desiredNeedsConfiguration !== acknowledgedNeedsConfiguration) {
      void flushNeedsConfiguration();
    }
  }

  function emitCatalogUpdated(snapshot, scope) {
    if (closed || !serviceHost || typeof serviceHost.emit !== 'function') return;
    let active;
    try {
      active = current();
    } catch {
      return;
    }
    if (active.scope !== scope) return;
    const payload = {
      state: snapshot.state,
      count: Array.isArray(snapshot.flat) ? snapshot.flat.length : 0,
      updatedAt: snapshot.updatedAt ?? null,
      stale: Boolean(snapshot.stale),
      generation: active.state.generation,
      hasError: Boolean(snapshot.error),
    };
    void Promise.resolve()
      .then(() => serviceHost.emit('catalog-updated', payload))
      .then(() => {
        hostPushSupported = true;
      }, error => {
        const status = error?.status;
        if (status === 0 || status === 400 || status === 404 || status === 501 || error?.code === 'HOST_UNAVAILABLE') {
          hostPushSupported = false;
        }
      });
  }

  const settingsStore = createSettingsStore({ dataDir, env });
  const targetResolver = createTargetResolver();
  const issuedTargetPaths = new Set();
  const previews = createPreviewCache({ now });
  const catalog = createCatalog({
    dataDir, env, now, execFileImpl, logger, onUpdate: emitCatalogUpdated,
  });
  const drafts = createDraftStore({ dataDir, now });
  const favoritesSource = createFavoritesSourceStore({ dataDir, now });
  let marketplaceSource = null;

  // The source store is constructed lazily: health, core settings and ordinary
  // editing must not touch marketplace source files or a source adapter.
  function marketplaceStore() {
    if (!marketplaceSource) {
      marketplaceSource = createMarketplaceSourceStoreImpl({ dataDir, now });
    }
    return marketplaceSource;
  }


  function current() {
    const state = settingsStore.get();
    const scope = scopeKey(state.settings, state.generation);
    return { state, scope };
  }

  let nativeSyncSeq = 0;
  let appliedNativeSyncSeq = 0;
  let nativeSettingsObserved = false;
  let lastNativeSyncError = null;
  let localSettingsSyncGate = null;

  function isUnsupportedNativeSettingsError(error) {
    const isNoHostEnv = (code, status, message) =>
      code === 'HOST_UNAVAILABLE'
      && status === 0
      && typeof message === 'string'
      && message.includes('not started by OpenChamber');
    if (error instanceof ServiceHostError) {
      return error.code === 'UNSUPPORTED'
        || error.status === 501
        || isNoHostEnv(error.code, error.status, error.message);
    }
    if (error && typeof error === 'object') {
      if (error.code === 'UNSUPPORTED' || error.status === 501) return true;
      if (isNoHostEnv(error.code, error.status, error.message)) return true;
    }
    return false;
  }

  function nativeSettingsUnavailableError() {
    return new ServiceError(
      503,
      'NATIVE_SETTINGS_UNAVAILABLE',
      'OpenChamber extension settings could not be verified. Retry once the host connection recovers.',
    );
  }

  async function readNativeSettingsRaw() {
    if (closed || !serviceHost || typeof serviceHost.readSettings !== 'function') {
      return { status: 'unsupported', raw: null };
    }
    try {
      const raw = await serviceHost.readSettings();
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { status: 'error', error: nativeSettingsUnavailableError() };
      }
      nativeSettingsObserved = true;
      return { status: 'ok', raw };
    } catch (error) {
      // Allow legacy fallback only BEFORE native settings support has ever been observed.
      if (!nativeSettingsObserved && isUnsupportedNativeSettingsError(error)) {
        return { status: 'unsupported', raw: null };
      }
      return { status: 'error', error: nativeSettingsUnavailableError() };
    }
  }

  async function syncNativeSettings({ allowDuringLocalGate = false } = {}) {
    if (!allowDuringLocalGate && localSettingsSyncGate) {
      await localSettingsSyncGate;
    }
    const reqSeq = ++nativeSyncSeq;
    const read = await readNativeSettingsRaw();
    // If a local POST /settings update is re-syncing native overrides, wait for it to finish
    // so obsolete callers never observe the temporary unmerged local fallback settings.
    if (!allowDuringLocalGate && localSettingsSyncGate) {
      await localSettingsSyncGate;
    }
    // Fence out-of-order/obsolete callback completions (including across local POST /settings updates).
    if (reqSeq < appliedNativeSyncSeq) {
      if (lastNativeSyncError) throw lastNativeSyncError;
      return current();
    }
    if (read.status === 'unsupported') {
      appliedNativeSyncSeq = reqSeq;
      lastNativeSyncError = null;
      return current();
    }
    if (read.status === 'error') {
      appliedNativeSyncSeq = reqSeq;
      lastNativeSyncError = read.error;
      targetResolver.reset();
      previews.clear();
      const hint = needsConfigurationMessage(read.error);
      if (hint) reportNeedsConfiguration(hint);
      throw read.error;
    }
    try {
      const synced = settingsStore.syncHostSettings(read.raw);
      appliedNativeSyncSeq = reqSeq;
      lastNativeSyncError = null;
      const scope = scopeKey(synced.settings, synced.generation);
      if (synced.changed) {
        targetResolver.reset();
        previews.clear();
        catalog.setScope(scope);
      }
      return { state: synced, scope };
    } catch (error) {
      appliedNativeSyncSeq = reqSeq;
      lastNativeSyncError = error;
      targetResolver.reset();
      previews.clear();
      const hint = needsConfigurationMessage(error);
      if (hint) reportNeedsConfiguration(hint);
      throw error;
    }
  }

  async function resolveRequestLocale(request, url) {
    const queryLocale = url.searchParams.get('locale');
    if (queryLocale && isOpenChamberLocale(queryLocale)) return queryLocale;
    const headerValue = request.headers[OPENCHAMBER_LOCALE_HEADER];
    const headerLocale = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    if (headerLocale && isOpenChamberLocale(headerLocale)) return headerLocale;
    if (!closed && serviceHost && typeof serviceHost.readLocale === 'function') {
      try {
        const hostLocale = await serviceHost.readLocale();
        if (hostLocale && isOpenChamberLocale(hostLocale)) return hostLocale;
      } catch { /* fall back to process env or en */ }
    }
    const envLocale = env[OPENCHAMBER_LOCALE_ENV];
    if (envLocale && isOpenChamberLocale(envLocale)) return envLocale;
    return 'en';
  }

  // A regular config snapshot only reads config and the primary-slot projection.
  async function configSnapshot() {
    try {
      const { state } = await syncNativeSettings();
      const target = targetResolver.resolve(state.settings, state.generation);
      const document = readConfigDocument(target);
      if (issuedTargetPaths.size >= 32 && !issuedTargetPaths.has(target.path)) {
        issuedTargetPaths.delete(issuedTargetPaths.values().next().value);
      }
      issuedTargetPaths.add(target.path);
      reportNeedsConfiguration(null);
      return {
        target: targetView(target, state.generation),
        baseHash: document.baseHash,
        groups: document.groups,
        primarySlots: describePrimarySlotsImpl({ config: document.config, groups: document.groups }),
      };
    } catch (error) {
      const hint = needsConfigurationMessage(error);
      if (hint) reportNeedsConfiguration(hint);
      throw error;
    }
  }

  async function readStatusView(locale = 'en') {
    let configResult = null;
    let configError = null;
    try {
      const read = await readNativeSettingsRaw();
      if (read.status === 'error') throw read.error;
      const state = settingsStore.peek(read.status === 'ok' ? read.raw : null);
      configResult = probeConfigForStatus(state.settings);
      reportNeedsConfiguration(null);
    } catch (error) {
      configError = error;
      if (error?.code === 'INVALID_NATIVE_SETTINGS' || error?.code === 'NATIVE_SETTINGS_UNAVAILABLE') {
        previews.clear();
      }
      const hint = needsConfigurationMessage(error);
      if (hint) reportNeedsConfiguration(hint);
    }
    let draftsList = null;
    let draftsError = null;
    try {
      draftsList = drafts.list().drafts;
    } catch (error) {
      draftsError = error;
    }
    return buildStatusView({
      configResult,
      configError,
      draftsList,
      draftsError,
      locale,
      checkedAt: now(),
    });
  }

  function marketplaceUnavailable() {
    return new ServiceError(409, 'MARKETPLACE_SOURCE_UNAVAILABLE',
      'The marketplace source is unavailable. Nothing was written.');
  }

  function validateMarketplacePreview(preview) {
    const binding = preview?.marketplaceBinding;
    if (!binding) return;
    let snapshot;
    try {
      snapshot = marketplaceStore().snapshot();
    } catch {
      throw marketplaceUnavailable();
    }
    if (!snapshot || snapshot.state !== 'ready') throw marketplaceUnavailable();
    if (snapshot.generation !== binding.sourceGeneration) {
      throw new ServiceError(409, 'MARKETPLACE_SOURCE_CHANGED',
        'The marketplace source generation changed. Nothing was written.');
    }
    if (snapshot.fingerprint !== binding.catalogFingerprint) {
      throw new ServiceError(409, 'MARKETPLACE_CATALOG_CHANGED',
        'The installed marketplace catalog changed. Nothing was written.');
    }
  }

  async function route(request, response) {
    if (request.headers.origin !== undefined) {
      throw new ServiceError(403, 'ORIGIN_REJECTED', 'Requests that carry a browser Origin are not accepted.');
    }
    if (request.headers['sec-fetch-site'] === 'cross-site') {
      throw new ServiceError(403, 'CROSS_SITE_REJECTED', 'Cross-site requests are not accepted.');
    }
    if (!authorized(request.headers.authorization, token)) throw unauthorized();

    let url;
    try {
      url = new URL(request.url ?? '/', 'http://127.0.0.1');
    } catch {
      throw badRequest('Invalid request URL.', 'BAD_PATH');
    }
    const method = request.method ?? 'GET';
    const routePath = url.pathname;

    if (routePath === '/health') {
      if (method !== 'GET') throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
      sendJson(response, 200, { ok: true, version: VERSION });
      return;
    }

    if (routePath === '/status') {
      if (method === 'GET') {
        const locale = await resolveRequestLocale(request, url);
        sendJson(response, 200, await readStatusView(locale));
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(request);
        requireKeys(body, ['id', 'value']);
        const actionId = requireString(body, 'id');
        if (actionId !== 'refresh') {
          sendJson(response, 400, {
            message: 'Unknown status action.',
            error: { code: 'INVALID_REQUEST', message: 'Unknown status action.' },
          });
          return;
        }
        const locale = await resolveRequestLocale(request, url);
        sendJson(response, 200, await readStatusView(locale));
        return;
      }
      throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use GET or POST.');
    }

    if (routePath === '/settings') {
      if (method === 'GET') {
        let state;
        let nativeSettingsError = null;
        try {
          ({ state } = await syncNativeSettings());
        } catch (error) {
          if (error?.code !== 'INVALID_NATIVE_SETTINGS' && error?.code !== 'NATIVE_SETTINGS_UNAVAILABLE') throw error;
          ({ state } = current());
          nativeSettingsError = error.message;
        }
        sendJson(response, 200, {
          settings: state.settings,
          localSettings: state.localSettings,
          generation: state.generation,
          customModelContext: state.customModelContext,
          preferHostPicker: state.preferHostPicker,
          hostManagedFields: state.hostManagedFields,
          ...(nativeSettingsError ? { nativeSettingsError } : {}),
        });
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(request);
        let releaseGate;
        const gate = new Promise(resolve => { releaseGate = resolve; });
        const prevGate = localSettingsSyncGate;
        localSettingsSyncGate = gate;
        let active;
        let nativeSettingsError = null;
        try {
          if (prevGate) await prevGate;
          const saved = settingsStore.update(body);
          appliedNativeSyncSeq = ++nativeSyncSeq;
          lastNativeSyncError = null;
          // A commit is synchronous, so settings cannot interleave with it. A new
          // generation invalidates the pinned target, previews and catalog state.
          targetResolver.reset();
          previews.clear();
          catalog.setScope(scopeKey(saved.settings, saved.generation));
          active = saved;
          try {
            ({ state: active } = await syncNativeSettings({ allowDuringLocalGate: true }));
          } catch (error) {
            if (error?.code !== 'INVALID_NATIVE_SETTINGS' && error?.code !== 'NATIVE_SETTINGS_UNAVAILABLE') throw error;
            nativeSettingsError = error.message;
          }
        } finally {
          if (localSettingsSyncGate === gate) localSettingsSyncGate = null;
          releaseGate();
        }
        if (!nativeSettingsError) {
          try {
            probeConfigForStatus(active.settings);
            reportNeedsConfiguration(null);
          } catch (error) {
            const hint = needsConfigurationMessage(error);
            if (hint) reportNeedsConfiguration(hint);
          }
        }
        sendJson(response, 200, {
          settings: active.settings,
          localSettings: active.localSettings,
          generation: active.generation,
          customModelContext: active.customModelContext,
          preferHostPicker: active.preferHostPicker,
          hostManagedFields: active.hostManagedFields,
          ...(nativeSettingsError ? { nativeSettingsError } : {}),
        });
        return;
      }
      throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use GET or POST.');
    }

    if (routePath === '/marketplace/source') {
      requireNoQuery(url, 'The marketplace source endpoint');
      if (method === 'GET') {
        sendJson(response, 200, marketplaceStore().get());
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(request);
        requireKeys(body, ['rootPath']);
        sendJson(response, 200, marketplaceStore().update(body.rootPath));
        return;
      }
      throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use GET or POST.');
    }

    if (routePath === '/marketplace/snapshot') {
      if (method !== 'GET') throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
      requireNoQuery(url, 'The marketplace snapshot endpoint');
      sendJson(response, 200, marketplaceStore().snapshot());
      return;
    }

    if (routePath === '/marketplace/config') {
      if (method !== 'GET') throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
      requireNoQuery(url, 'The marketplace config endpoint');
      const { state } = await syncNativeSettings();
      const target = targetResolver.resolve(state.settings, state.generation);
      const document = readConfigDocument(target);
      const catalog = marketplaceStore().snapshot();
      const projection = describeMarketplaceConfigImpl({
        text: document.text,
        groups: document.groups,
        catalog,
      });
      sendJson(response, 200, {
        target: targetView(target, state.generation),
        baseHash: document.baseHash,
        catalog,
        ...projection,
      });
      return;
    }

    if (routePath === '/config') {
      if (method !== 'GET') throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
      sendJson(response, 200, await configSnapshot());
      return;
    }

    if (routePath === '/preview') {
      if (method !== 'POST') throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
      const body = await readJsonBody(request);
      requireKeys(body, ['baseHash', 'generation', 'changes', 'marketplace', 'primaryCreations']);
      const { state } = await syncNativeSettings();
      const generation = requireString(body, 'generation');
      if (generation !== state.generation) {
        throw new ServiceError(409, 'TARGET_CHANGED',
          'The config target or settings changed. Reload before previewing.');
      }
      const baseHash = requireString(body, 'baseHash');
      if (!Array.isArray(body.changes)) throw badRequest('Expected a changes array.', 'INVALID_REQUEST');
      if (body.changes.length > MAX_CHANGED_PATHS) {
        throw badRequest(`At most ${MAX_CHANGED_PATHS} queues can be edited at once.`, 'TOO_MANY_CHANGES');
      }
      const target = targetResolver.resolve(state.settings, state.generation);
      const document = readConfigDocument(target);
      if (document.baseHash !== baseHash) {
        throw new ServiceError(409, 'BASE_HASH_MISMATCH',
          'The config changed on disk. Reload it and review your edits again.');
      }
      const hasMarketplace = Object.hasOwn(body, 'marketplace');
      const hasPrimaryCreations = Object.hasOwn(body, 'primaryCreations');
      const prepared = prepareConfigEdit({
        text: document.text,
        groups: document.groups,
        changes: body.changes,
        ...(hasMarketplace ? {
          marketplace: body.marketplace,
          marketplaceCatalog: marketplaceStore().snapshot(),
        } : {}),
        ...(hasPrimaryCreations ? { primaryCreations: body.primaryCreations } : {}),
      });
      const marketplaceBinding = hasMarketplace ? (prepared.marketplaceBinding ?? null) : undefined;
      const afterHash = hashText(prepared.after);
      if (!prepared.changed.length) {
        sendJson(response, 200, {
          target: targetView(target, state.generation),
          baseHash: document.baseHash,
          afterHash,
          diff: '',
          changed: [],
          previewToken: null,
          expiresAt: null,
          ...(hasMarketplace ? { marketplaceBinding } : {}),
        });
        return;
      }
      const diff = renderModelValueDiffs({
        fileName: path.basename(target.path),
        blocks: prepared.changedValues,
      });
      const preview = previews.add({
        target: Object.freeze(targetView(target, state.generation)),
        generation: state.generation,
        baseHash: document.baseHash,
        afterHash,
        after: prepared.after,
        changed: Object.freeze([...prepared.changed]),
        ...(hasMarketplace ? {
          marketplaceBinding,
          marketplaceCreations: prepared.marketplaceCreations,
        } : {}),
      });
      sendJson(response, 200, {
        target: preview.target,
        baseHash: preview.baseHash,
        afterHash: preview.afterHash,
        diff,
        changed: [...preview.changed],
        previewToken: preview.token,
        expiresAt: preview.expiresAt,
        ...(hasMarketplace ? { marketplaceBinding } : {}),
      });
      return;
    }

    if (routePath === '/commit') {
      if (method !== 'POST') throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
      const body = await readJsonBody(request);
      requireKeys(body, ['previewToken']);
      const tokenValue = requireString(body, 'previewToken');
      const { state } = await syncNativeSettings();
      const preview = previews.get(tokenValue);
      if (!preview) {
        throw new ServiceError(409, 'PREVIEW_INVALID',
          'That preview is missing, expired or already used. Preview the diff again.');
      }
      if (preview.generation !== state.generation) {
        previews.delete(tokenValue);
        throw new ServiceError(409, 'TARGET_CHANGED',
          'The config target or settings changed. Nothing was written.');
      }
      let target;
      try {
        target = targetResolver.resolve(state.settings, state.generation);
      } catch (error) {
        previews.delete(tokenValue);
        throw error;
      }
      if (target.path !== preview.target.path) {
        previews.delete(tokenValue);
        throw new ServiceError(409, 'TARGET_CHANGED',
          'The config target changed. Nothing was written.');
      }
      const document = readConfigDocument(target);
      if (document.baseHash !== preview.baseHash) {
        previews.delete(tokenValue);
        throw new ServiceError(409, 'BASE_HASH_MISMATCH',
          'The config changed after preview. Nothing was written; reload and preview again.');
      }
      // Consuming the token before the replacement guarantees at most one
      // backup/replacement per token, even when the caller never sees the answer.
      previews.take(tokenValue);
      const suppliedValidate = typeof commitHooks?.validatePreview === 'function'
        ? commitHooks.validatePreview
        : null;
      const hooks = {
        ...(commitHooks ?? {}),
        validatePreview(previewRecord) {
          if (suppliedValidate) suppliedValidate(previewRecord);
          validateMarketplacePreview(previewRecord);
        },
      };
      const { backup } = commitConfig({
        targetPath: target.path,
        before: document.text,
        after: preview.after,
        hooks,
        preview,
      });
      sendJson(response, 200, {
        ok: true,
        target: targetView(target, state.generation),
        baseHash: preview.afterHash,
        backup,
        changed: [...preview.changed],
      });
      return;
    }

    if (routePath === '/reconcile') {
      if (method !== 'POST') throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
      const body = await readJsonBody(request);
      requireKeys(body, ['previewToken', 'generation']);
      if (body.previewToken !== null && body.previewToken !== undefined
        && typeof body.previewToken !== 'string') {
        throw badRequest('previewToken must be a string or null.', 'INVALID_REQUEST');
      }
      // Revoke before generation, target resolution or a config read can throw:
      // a temporarily missing file must not leave the old token alive.
      if (typeof body.previewToken === 'string') previews.delete(body.previewToken);
      const generation = requireString(body, 'generation');
      const { state } = await syncNativeSettings();
      if (generation !== state.generation) {
        throw new ServiceError(409, 'TARGET_CHANGED',
          'The config target or settings changed. Reload before reconciling.');
      }
      try {
        const target = targetResolver.resolve(state.settings, state.generation);
        const document = readConfigDocument(target);
        reportNeedsConfiguration(null);
        sendJson(response, 200, {
          target: targetView(target, state.generation),
          baseHash: document.baseHash,
          groups: document.groups,
          primarySlots: describePrimarySlotsImpl({ config: document.config, groups: document.groups }),
        });
      } catch (error) {
        const hint = needsConfigurationMessage(error);
        if (hint) reportNeedsConfiguration(hint);
        throw error;
      }
      return;
    }

    if (routePath === '/models') {
      if (method !== 'GET') throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
      const { state, scope } = await syncNativeSettings();
      sendJson(response, 200, { ...catalog.status(state.settings, scope), pushAvailable: hostPushSupported });
      return;
    }

    if (routePath === '/models/refresh') {
      if (method !== 'POST') throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use POST.');
      const body = await readJsonBody(request);
      requireKeys(body, []);
      const { state, scope } = await syncNativeSettings();
      sendJson(response, 200, { ...catalog.refresh(state.settings, scope), pushAvailable: hostPushSupported });
      return;
    }

    if (routePath === '/favorites/source') {
      if (method === 'GET') {
        sendJson(response, 200, favoritesSource.get());
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(request);
        requireKeys(body, ['filePath']);
        sendJson(response, 200, favoritesSource.update(body.filePath));
        return;
      }
      throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use GET or POST.');
    }

    if (routePath === '/favorites/snapshot') {
      if (method !== 'GET') throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use GET.');
      sendJson(response, 200, favoritesSource.snapshot());
      return;
    }

    if (routePath === '/drafts') {
      if (method === 'GET') {
        sendJson(response, 200, drafts.list());
        return;
      }
      if (method === 'POST') {
        const body = await readJsonBody(request);
        let targetPath;
        try {
          const { state } = await syncNativeSettings();
          const activeTarget = targetResolver.resolve(state.settings, state.generation);
          targetPath = (typeof body.targetPath === 'string' && body.targetPath !== activeTarget.path && issuedTargetPaths.has(body.targetPath))
            ? body.targetPath
            : activeTarget.path;
        } catch (error) {
          if ((error?.code === 'INVALID_NATIVE_SETTINGS' || error?.code === 'NATIVE_SETTINGS_UNAVAILABLE')
            && typeof body.targetPath === 'string' && issuedTargetPaths.has(body.targetPath)) {
            targetPath = body.targetPath;
          } else {
            throw error;
          }
        }
        sendJson(response, 200, drafts.save(body, { targetPath }));
        return;
      }
      throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use GET or POST.');
    }

    if (routePath.startsWith('/drafts/')) {
      if (method !== 'DELETE') throw new ServiceError(405, 'METHOD_NOT_ALLOWED', 'Use DELETE.');
      let id;
      try {
        id = decodeURIComponent(routePath.slice('/drafts/'.length));
      } catch {
        throw badRequest('Invalid draft id.', 'INVALID_REQUEST');
      }
      sendJson(response, 200, drafts.remove(id));
      return;
    }

    throw notFound();
  }

  const server = http.createServer((request, response) => {
    route(request, response).catch(error => {
      const publicError = toPublicError(error);
      if (!(error instanceof ServiceError)) {
        logger(`Service error ${publicError.code}: ${error?.stack ?? error}`);
      }
      sendJson(response, publicError.status, {
        error: { code: publicError.code, message: publicError.message },
      });
    });
  });
  server.requestTimeout = 20_000;
  server.headersTimeout = 10_000;
  let closePromise;

  return {
    server,
    close() {
      if (closePromise) return closePromise;
      closed = true;

      const start = operation => {
        try {
          return Promise.resolve(operation());
        } catch (error) {
          return Promise.reject(error);
        }
      };
      const starts = [];
      starts.push(start(() => catalog.shutdown()));
      starts.push(new Promise((resolve, reject) => {
        const timer = setTimeout(() => server.closeAllConnections?.(), 1000);
        server.close(error => {
          clearTimeout(timer);
          if (error && error.code !== 'ERR_SERVER_NOT_RUNNING') reject(error);
          else resolve();
        });
        server.closeIdleConnections?.();
      }));
      closePromise = Promise.allSettled(starts).then(results => {
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
      });
      return closePromise;
    },
  };
}

function parsePort(value) {
  if (typeof value !== 'string' || !/^\d{1,5}$/.test(value)) return null;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return null;
  return port;
}

export async function startService({ env = process.env } = {}) {
  const port = parsePort(env.OPENCHAMBER_SERVICE_PORT);
  const token = env.OPENCHAMBER_SERVICE_TOKEN;
  if (port === null || typeof token !== 'string' || !token) {
    throw new Error('OPENCHAMBER_SERVICE_PORT and OPENCHAMBER_SERVICE_TOKEN are required.');
  }
  const service = createServiceServer({ env });
  await new Promise((resolve, reject) => {
    service.server.once('error', reject);
    service.server.listen(port, '127.0.0.1', resolve);
  });
  const stop = () => {
    service.close().then(() => { process.exit(0); }, () => { process.exit(1); });
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return service;
}
