import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { OPENCHAMBER_LOCALE_HEADER } from '@openchamber/sdk';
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

test('service remains fail-safe when serviceHost.readSettings() rejects', async () => {
  const root = makeRoot('native-settings-failsafe');
  const env = makeEnv(root);
  const configFile = standardConfig(root);

  const context = await startService(env, {
    serviceHost: {
      async emit() { return { delivered: true }; },
      async needsConfiguration() { return { saved: true }; },
      async readSettings() { throw new Error('HOST_UNAVAILABLE'); },
      async readLocale() { throw new Error('HOST_UNAVAILABLE'); },
    },
  });
  try {
    const cfg = await configSnapshot(context.baseUrl);
    assert.equal(cfg.target.path, fs.realpathSync(configFile));
    const statusRes = await call(context.baseUrl, 'GET', '/status');
    assert.equal(statusRes.status, 200);
    assert.equal(guestStatusViewSchema.parse(statusRes.body).summary, 'OMOS · Ready');
    assert.equal((await call(context.baseUrl, 'GET', '/settings')).body.settings.configFile, settingsFor(env).configFile);
  } finally {
    await context.close();
  }
});
