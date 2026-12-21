import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { OPENCHAMBER_LOCALE_HEADER, ServiceHostError } from '@openchamber/sdk';
import { guestStatusViewSchema } from '@openchamber/sdk/schemas';
import { formatStatusTimestamp } from '../../src/backend/status-view.js';
import {
  SAMPLE_CONFIG,
  call,
  configSnapshot,
  makeEnv,
  makeRoot,
  previewChange,
  settingsFor,
  standardConfig,
  startService,
  writeFile,
} from './helpers.mjs';

test('native settings sync via serviceHost.readSettings() overrides core fields and rotates generation to invalidate previews', async () => {
  const root = makeRoot('native-settings-pin');
  const env = makeEnv(root);
  const firstFile = standardConfig(root);
  const secondFile = writeFile(path.join(root, 'second', 'omos.jsonc'), SAMPLE_CONFIG.replace('openai/gpt-5', 'openai/gpt-5-alt'));

  let hostSettings = {
    'config-path': firstFile,
    'opencode-binary': '',
    'server-cwd': '',
    'opencode-config-dir': '',
    'prefer-host-picker': 'false',
  };
  const needsConfig = [];

  const context = await startService(env, {
    serviceHost: {
      async emit() { return { delivered: true }; },
      async needsConfiguration(msg) { needsConfig.push(msg); return { saved: true }; },
      async readSettings() { return { ...hostSettings }; },
      async readLocale() { return 'en-US'; },
    },
  });
  try {
    const initialSettings = await call(context.baseUrl, 'GET', '/settings');
    assert.equal(initialSettings.status, 200);
    assert.equal(initialSettings.body.settings.configFile, firstFile);
    assert.equal(initialSettings.body.customModelContext, false);
    assert.equal(initialSettings.body.preferHostPicker, false);
    assert.deepEqual(initialSettings.body.hostManagedFields, ['configFile']);

    const snap1 = await configSnapshot(context.baseUrl);
    const plain = snap1.groups.find(group => group.name === 'plain');
    const preview = await previewChange(context.baseUrl, {
      path: plain.path,
      models: [{ id: 'openai/gpt-6', variant: '' }],
    }, snap1);
    assert.equal(preview.status, 200);
    const previewToken = preview.body.previewToken;
    assert.ok(previewToken);

    // Toggling prefer-host-picker alone must NOT rotate generation or invalidate the preview!
    hostSettings = { ...hostSettings, 'prefer-host-picker': 'true' };
    const afterToggle = await call(context.baseUrl, 'GET', '/settings');
    assert.equal(afterToggle.status, 200);
    assert.equal(afterToggle.body.generation, snap1.target.generation);
    assert.equal(afterToggle.body.preferHostPicker, true);

    // Changing config-path in native settings rotates generation and revokes the pending preview token.
    hostSettings = { ...hostSettings, 'config-path': secondFile };
    const blockedCommit = await call(context.baseUrl, 'POST', '/commit', {
      body: { previewToken },
    });
    assert.equal(blockedCommit.status, 409);
    assert.equal(blockedCommit.body.error.code, 'PREVIEW_INVALID');
    assert.equal(fs.readFileSync(firstFile, 'utf8'), SAMPLE_CONFIG, 'first file must remain untouched');
    assert.equal(
      fs.readFileSync(secondFile, 'utf8'),
      SAMPLE_CONFIG.replace('openai/gpt-5', 'openai/gpt-5-alt'),
      'second file must remain untouched',
    );

    // Stale generation on /preview is also refused.
    const stalePreview = await call(context.baseUrl, 'POST', '/preview', {
      body: {
        baseHash: snap1.baseHash,
        generation: snap1.target.generation,
        changes: [{ path: plain.path, models: [{ id: 'openai/gpt-6', variant: '' }] }],
      },
    });
    assert.equal(stalePreview.status, 409);
    assert.equal(stalePreview.body.error.code, 'TARGET_CHANGED');

    // Reloading picks up the new target and new generation.
    const snap2 = await configSnapshot(context.baseUrl);
    assert.notEqual(snap2.target.generation, snap1.target.generation);
    assert.equal(snap2.target.path, fs.realpathSync(secondFile));

    // Setting a custom opencode-binary or server-cwd marks customModelContext = true.
    hostSettings = { ...hostSettings, 'opencode-binary': '/custom/opencode' };
    const withBin = await call(context.baseUrl, 'GET', '/settings');
    assert.equal(withBin.body.customModelContext, true);
    assert.deepEqual(withBin.body.hostManagedFields, ['configFile', 'opencodeBin']);
  } finally {
    await context.close();
  }
});

test('invalid native settings fail explicitly without silent fallback while keeping /health and /settings openable', async () => {
  const root = makeRoot('native-settings-invalid');
  const env = makeEnv(root);
  const discovered = standardConfig(root);

  let hostSettings = {
    'config-path': 'relative/not-absolute.jsonc',
    'opencode-binary': '',
    'server-cwd': '',
    'opencode-config-dir': '',
    'prefer-host-picker': 'false',
  };
  const needsConfig = [];

  const context = await startService(env, {
    serviceHost: {
      async emit() { return { delivered: true }; },
      async needsConfiguration(msg) { needsConfig.push(msg); return { saved: true }; },
      async readSettings() { return { ...hostSettings }; },
    },
  });
  try {
    // /health stays passive and 200
    assert.equal((await call(context.baseUrl, 'GET', '/health')).status, 200);
    assert.deepEqual(needsConfig, []);

    // /config refuses the invalid native setting instead of falling back to discovered file
    const cfg = await call(context.baseUrl, 'GET', '/config');
    assert.equal(cfg.status, 400);
    assert.equal(cfg.body.error.code, 'INVALID_NATIVE_SETTINGS');

    // /settings stays openable (200) and surfaces nativeSettingsError
    const settingsRes = await call(context.baseUrl, 'GET', '/settings');
    assert.equal(settingsRes.status, 200);
    assert.match(settingsRes.body.nativeSettingsError, /absolute path/i);

    // /status stays 200 with a schema-valid GuestStatusView showing Settings error and no path leak
    const statusRes = await call(context.baseUrl, 'GET', '/status');
    assert.equal(statusRes.status, 200);
    const view = guestStatusViewSchema.parse(statusRes.body);
    assert.equal(view.summary, 'OMOS · Settings error');
    assert.equal(statusRes.text.includes(discovered), false);
    assert.equal(statusRes.text.includes('not-absolute.jsonc'), false);

    // Fixing native settings clears the error and loads cleanly
    hostSettings = { ...hostSettings, 'config-path': '' };
    const recovered = await call(context.baseUrl, 'GET', '/config');
    assert.equal(recovered.status, 200);
    assert.equal(recovered.body.target.path, fs.realpathSync(discovered));
  } finally {
    await context.close();
  }
});

test('GET /status peeks native settings without writing settings.json and formats timestamps using host locale precedence', async () => {
  const root = makeRoot('status-locale');
  const env = makeEnv(root, { OPENCHAMBER_LOCALE: 'ja-JP' });
  const settingsFile = path.join(env.OPENCHAMBER_SERVICE_DATA_DIR, 'settings.json');
  const configFile = standardConfig(root);
  const fixedNow = Date.UTC(2026, 11, 19, 14, 30, 0);

  let hostLocale = 'de-DE';
  const context = await startService(env, {
    now: () => fixedNow,
    serviceHost: {
      async emit() { return { delivered: true }; },
      async needsConfiguration() { return { saved: true }; },
      async readSettings() { return { 'config-path': configFile }; },
      async readLocale() { return hostLocale; },
    },
  });
  try {
    // 1. No query/header locale -> uses serviceHost.readLocale() ('de-DE')
    const viaHost = await call(context.baseUrl, 'GET', '/status');
    assert.equal(viaHost.status, 200);
    assert.equal(fs.existsSync(settingsFile), false, '/status with native settings must still not write settings.json');
    const hostView = guestStatusViewSchema.parse(viaHost.body);
    const checkedHost = hostView.rows.find(row => row.id === 'checked');
    assert.equal(checkedHost.value, formatStatusTimestamp(fixedNow, 'de-DE'));

    // 2. Request header x-openchamber-locale overrides serviceHost.readLocale()
    const viaHeader = await call(context.baseUrl, 'GET', '/status', {
      headers: { [OPENCHAMBER_LOCALE_HEADER]: 'pt-BR' },
    });
    assert.equal(viaHeader.status, 200);
    const headerView = guestStatusViewSchema.parse(viaHeader.body);
    assert.equal(headerView.rows.find(row => row.id === 'checked').value, formatStatusTimestamp(fixedNow, 'pt-BR'));

    // 3. Query param ?locale= takes top precedence
    const viaQuery = await call(context.baseUrl, 'GET', '/status?locale=en-US', {
      headers: { [OPENCHAMBER_LOCALE_HEADER]: 'pt-BR' },
    });
    assert.equal(viaQuery.status, 200);
    const queryView = guestStatusViewSchema.parse(viaQuery.body);
    assert.equal(queryView.rows.find(row => row.id === 'checked').value, formatStatusTimestamp(fixedNow, 'en-US'));

    // 4. Draft timestamp tooltip uses resolved locale too
    const snap = await configSnapshot(context.baseUrl);
    const plain = snap.groups.find(group => group.name === 'plain');
    await call(context.baseUrl, 'POST', '/drafts', {
      body: {
        targetPath: snap.target.path,
        baseHash: snap.baseHash,
        originals: [{ path: plain.path, models: plain.models }],
        changes: [{ path: plain.path, models: [{ id: 'openai/gpt-6', variant: '' }] }],
      },
    });
    const withDraft = await call(context.baseUrl, 'POST', '/status?locale=de-DE', {
      body: { id: 'refresh' },
    });
    assert.equal(withDraft.status, 200);
    const draftView = guestStatusViewSchema.parse(withDraft.body);
    const draftRow = draftView.rows.find(row => row.id === 'drafts');
    assert.equal(draftRow.tooltip, `Latest draft updated ${formatStatusTimestamp(fixedNow, 'de-DE')}`);

    // 5. Fallback to OPENCHAMBER_LOCALE env when readLocale throws
    hostLocale = 'invalid!!locale';
    const viaEnv = await call(context.baseUrl, 'GET', '/status');
    const envView = guestStatusViewSchema.parse(viaEnv.body);
    assert.equal(envView.rows.find(row => row.id === 'checked').value, formatStatusTimestamp(fixedNow, 'ja-JP'));
  } finally {
    await context.close();
  }
});

test('unsupported readSettings falls back cleanly while transient failures fail closed and revoke active previews', async () => {
  const root = makeRoot('native-settings-failsafe');
  const env = makeEnv(root);
  const configFile = standardConfig(root);

  // 1. UNSUPPORTED (older host) falls back cleanly to local/discovered settings.
  const unsupportedCtx = await startService(env, {
    serviceHost: {
      async emit() { return { delivered: true }; },
      async needsConfiguration() { return { saved: true }; },
      async readSettings() { throw new ServiceHostError('not supported', 'UNSUPPORTED', 501); },
      async readLocale() { throw new ServiceHostError('not supported', 'UNSUPPORTED', 501); },
    },
  });
  try {
    const cfg = await configSnapshot(unsupportedCtx.baseUrl);
    assert.equal(cfg.target.path, fs.realpathSync(configFile));
    const statusRes = await call(unsupportedCtx.baseUrl, 'GET', '/status');
    assert.equal(statusRes.status, 200);
    assert.equal(guestStatusViewSchema.parse(statusRes.body).summary, 'OMOS · Ready');
    const sRes = await call(unsupportedCtx.baseUrl, 'GET', '/settings');
    assert.equal(sRes.body.settings.configFile, settingsFor(env).configFile);
    assert.equal(sRes.body.localSettings.configFile, settingsFor(env).configFile);
  } finally {
    await unsupportedCtx.close();
  }

  // 2. Transient readSettings() failure fails closed for target-sensitive ops, revokes outstanding previews,
  //    and cannot bypass invalid native settings, while keeping /health and /settings openable.
  let mode = 'ok';
  let hostSettings = { 'config-path': configFile };
  const failingCtx = await startService(env, {
    serviceHost: {
      async emit() { return { delivered: true }; },
      async needsConfiguration() { return { saved: true }; },
      async readSettings() {
        if (mode === 'transient-fail') {
          throw new ServiceHostError('OpenChamber did not answer.', 'HOST_UNAVAILABLE', 503);
        }
        if (mode === 'late-unsupported') {
          throw new ServiceHostError('not supported', 'UNSUPPORTED', 501);
        }
        return { ...hostSettings };
      },
    },
  });
  try {
    const snap = await configSnapshot(failingCtx.baseUrl);
    const plain = snap.groups.find(group => group.name === 'plain');
    const preview = await previewChange(failingCtx.baseUrl, {
      path: plain.path,
      models: [{ id: 'openai/gpt-6', variant: '' }],
    }, snap);
    assert.equal(preview.status, 200);
    const previewToken = preview.body.previewToken;

    // Transient failure during /commit must fail closed (503) and revoke the preview token!
    mode = 'transient-fail';
    const failedCommit = await call(failingCtx.baseUrl, 'POST', '/commit', { body: { previewToken } });
    assert.equal(failedCommit.status, 503);
    assert.equal(failedCommit.body.error.code, 'NATIVE_SETTINGS_UNAVAILABLE');
    assert.equal(fs.readFileSync(configFile, 'utf8'), SAMPLE_CONFIG);

    // /config fails closed (503); /status reports Settings error; /health and /settings stay 200.
    const failedCfg = await call(failingCtx.baseUrl, 'GET', '/config');
    assert.equal(failedCfg.status, 503);
    assert.equal(failedCfg.body.error.code, 'NATIVE_SETTINGS_UNAVAILABLE');
    const failedStatus = await call(failingCtx.baseUrl, 'GET', '/status');
    assert.equal(failedStatus.status, 200);
    assert.equal(guestStatusViewSchema.parse(failedStatus.body).summary, 'OMOS · Settings error');
    assert.equal((await call(failingCtx.baseUrl, 'GET', '/health')).status, 200);
    const settingsRes = await call(failingCtx.baseUrl, 'GET', '/settings');
    assert.equal(settingsRes.status, 200);
    assert.match(settingsRes.body.nativeSettingsError, /could not be verified/i);

    // Once host recovers, the previously revoked preview token remains rejected (409 PREVIEW_INVALID).
    mode = 'ok';
    const afterRecoveryCommit = await call(failingCtx.baseUrl, 'POST', '/commit', { body: { previewToken } });
    assert.equal(afterRecoveryCommit.status, 409);
    assert.equal(afterRecoveryCommit.body.error.code, 'PREVIEW_INVALID');

    // Once native settings support has been established, even a subsequent 404/501 UNSUPPORTED fails closed.
    mode = 'late-unsupported';
    const lateUnsupportedCfg = await call(failingCtx.baseUrl, 'GET', '/config');
    assert.equal(lateUnsupportedCfg.status, 503);
    assert.equal(lateUnsupportedCfg.body.error.code, 'NATIVE_SETTINGS_UNAVAILABLE');

    // A native-settings failure observed only via GET /status must also revoke active previews!
    mode = 'ok';
    const snap2 = await configSnapshot(failingCtx.baseUrl);
    const plain2 = snap2.groups.find(group => group.name === 'plain');
    const preview2 = await previewChange(failingCtx.baseUrl, {
      path: plain2.path,
      models: [{ id: 'openai/gpt-6', variant: '' }],
    }, snap2);
    assert.equal(preview2.status, 200);
    mode = 'transient-fail';
    assert.equal((await call(failingCtx.baseUrl, 'GET', '/status')).status, 200);
    mode = 'ok';
    const commitAfterStatusFail = await call(failingCtx.baseUrl, 'POST', '/commit', {
      body: { previewToken: preview2.body.previewToken },
    });
    assert.equal(commitAfterStatusFail.status, 409);
    assert.equal(commitAfterStatusFail.body.error.code, 'PREVIEW_INVALID');

    // After native config-path switches from A to B, saving a recovery draft for previously issued target A still succeeds
    // while stale-target commits remain rejected.
    const otherFile = writeFile(path.join(root, 'other-recovery', 'omos.jsonc'), SAMPLE_CONFIG);
    hostSettings = { 'config-path': otherFile };
    const draftForOldTarget = await call(failingCtx.baseUrl, 'POST', '/drafts', {
      body: {
        targetPath: snap2.target.path,
        baseHash: snap2.baseHash,
        originals: [{ path: plain2.path, models: plain2.models }],
        changes: [{ path: plain2.path, models: [{ id: 'openai/gpt-6', variant: '' }] }],
      },
    });
    assert.equal(draftForOldTarget.status, 200);
    assert.equal(draftForOldTarget.body.draft.targetPath, snap2.target.path);
  } finally {
    await failingCtx.close();
  }
});

test('fences reversed concurrent native readSettings callbacks and keeps localSettings separate from native overrides', async () => {
  const root = makeRoot('native-settings-fence-and-local');
  const env = makeEnv(root);
  const localFile = standardConfig(root);
  const nativeFileA = writeFile(path.join(root, 'native-a', 'omos.jsonc'), SAMPLE_CONFIG.replace('openai/gpt-5', 'openai/gpt-5-a'));
  const nativeFileB = writeFile(path.join(root, 'native-b', 'omos.jsonc'), SAMPLE_CONFIG.replace('openai/gpt-5', 'openai/gpt-5-b'));

  // Persist an explicit local setting pointing to localFile.
  const queue = [];
  let immediateSettings = { 'config-path': nativeFileA };
  let useQueue = false;

  const context = await startService(env, {
    serviceHost: {
      async emit() { return { delivered: true }; },
      async needsConfiguration() { return { saved: true }; },
      readSettings() {
        if (!useQueue) return Promise.resolve({ ...immediateSettings });
        return new Promise((resolve) => {
          queue.push(resolve);
        });
      },
    },
  });
  try {
    // 1. GET /settings exposes localSettings distinct from effective native-overridden settings.
    const savedLocal = await call(context.baseUrl, 'POST', '/settings', {
      body: {
        configFile: localFile,
        opencodeBin: 'opencode',
        modelCwd: root,
        opencodeConfigDir: '',
      },
    });
    assert.equal(savedLocal.status, 200);
    assert.equal(savedLocal.body.settings.configFile, nativeFileA);
    assert.equal(savedLocal.body.localSettings.configFile, localFile);

    // Editing an unrelated local field using localSettings preserves localFile when native override is cleared.
    const updatedLocal = await call(context.baseUrl, 'POST', '/settings', {
      body: { ...savedLocal.body.localSettings, opencodeBin: 'opencode' },
    });
    assert.equal(updatedLocal.body.localSettings.configFile, localFile);
    immediateSettings = { 'config-path': '' };
    const afterClear = await call(context.baseUrl, 'GET', '/settings');
    assert.equal(afterClear.body.settings.configFile, localFile);
    assert.equal(afterClear.body.localSettings.configFile, localFile);

    // 2. Reversed concurrent readSettings callbacks: older response (nativeFileA) arriving AFTER
    //    newer response (nativeFileB) must not revert target B, rotate B's generation, or clear B's previews!
    useQueue = true;
    const req1 = call(context.baseUrl, 'GET', '/config');
    while (queue.length < 1) await new Promise(r => setTimeout(r, 5));
    const req2 = call(context.baseUrl, 'GET', '/config');
    while (queue.length < 2) await new Promise(r => setTimeout(r, 5));

    // Resolve request 2 FIRST with nativeFileB.
    queue[1]({ 'config-path': nativeFileB });
    const res2 = await req2;
    assert.equal(res2.status, 200);
    assert.equal(res2.body.target.path, fs.realpathSync(nativeFileB));
    const genB = res2.body.target.generation;

    // Create a preview on B while req1 is still pending.
    useQueue = false;
    immediateSettings = { 'config-path': nativeFileB };
    const plainB = res2.body.groups.find(group => group.name === 'plain');
    const previewB = await previewChange(context.baseUrl, {
      path: plainB.path,
      models: [{ id: 'openai/gpt-6', variant: '' }],
    }, res2.body);
    assert.equal(previewB.status, 200);

    // Now resolve the delayed older req1 with stale nativeFileA.
    queue[0]({ 'config-path': nativeFileA });
    const res1 = await req1;
    assert.equal(res1.status, 200);
    // Active target must remain nativeFileB with generation genB, and previewB must still be valid!
    const afterStale = await call(context.baseUrl, 'GET', '/settings');
    assert.equal(afterStale.body.settings.configFile, nativeFileB);
    assert.equal(afterStale.body.generation, genB);
    const commitB = await call(context.baseUrl, 'POST', '/commit', {
      body: { previewToken: previewB.body.previewToken },
    });
    assert.equal(commitB.status, 200);
  } finally {
    await context.close();
  }
});
