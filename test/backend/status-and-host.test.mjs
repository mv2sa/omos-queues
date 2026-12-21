import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { ServiceHostError } from '@openchamber/sdk';
import { guestStatusViewSchema } from '@openchamber/sdk/schemas';
import {
  SAMPLE_CONFIG,
  call,
  configSnapshot,
  makeEnv,
  makeRoot,
  settingsFor,
  standardConfig,
  startService,
  waitFor,
  writeFile,
} from './helpers.mjs';

function makeMockServiceHost({ failEmit = null, failNeedsConfig = null } = {}) {
  const emits = [];
  const needsConfig = [];
  return {
    emits,
    needsConfig,
    host: {
      async emit(topic, data) {
        emits.push({ topic, data });
        if (failEmit) throw failEmit();
        return { delivered: true };
      },
      async needsConfiguration(message) {
        needsConfig.push(message);
        if (failNeedsConfig) throw failNeedsConfig();
        return { saved: true };
      },
    },
  };
}

function assertValidStatusView(body) {
  const parsed = guestStatusViewSchema.parse(body);
  assert.ok(parsed.summary && parsed.summary.length <= 60, `summary must be <= 60 chars: ${parsed.summary}`);
  return parsed;
}

test('GET /status and POST /status return schema-valid GuestStatusView without leaking private config data or preset names', async () => {
  const root = makeRoot('status-ready');
  const env = makeEnv(root);
  const secretToken = 'synthetic-secret-token-xyz987';
  const secretPrompt = 'do-not-leak-this-prompt-text';
  const sensitivePresetName = 'secretPresetToken123';
  const configFile = settingsFor(env).configFile;
  writeFile(configFile, `{
    // ${secretToken}
    "preset": "${sensitivePresetName}",
    "presets": {
      "${sensitivePresetName}": {
        "review": { "model": "openai/gpt-5", "prompt": "${secretPrompt}" }
      },
      "fast": {
        "worker": { "model": "anthropic/claude-sonnet-4" }
      }
    },
    "agents": {
      "plain": { "model": "openai/gpt-5", "description": "private-agent-desc" }
    }
  }\n`);

  let cliCalls = 0;
  const context = await startService(env, {
    execFileImpl() { cliCalls += 1; throw new Error('status must not invoke CLI'); },
  });
  try {
    const res = await call(context.baseUrl, 'GET', '/status?locale=en&directory=%2Ftmp%2Fproj&sessionId=ses_1');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const view = assertValidStatusView(res.body);
    assert.equal(view.summary, 'OMOS · Ready');
    assert.deepEqual(view.controls, [{ kind: 'button', id: 'refresh', label: 'Refresh' }]);

    const configRow = view.rows.find(row => row.id === 'config');
    assert.equal(configRow.dot, 'success');
    assert.equal(configRow.value, 'Ready');

    const presetsRow = view.rows.find(row => row.id === 'presets');
    assert.equal(presetsRow.value, '2 presets · 3 queues');
    assert.deepEqual(presetsRow.badge, { label: 'Active set', tone: 'info' });

    const draftsRow = view.rows.find(row => row.id === 'drafts');
    assert.equal(draftsRow.value, 'None');

    // Never leak raw config, plain-text preset names, prompts, model IDs, local paths, or secrets.
    for (const forbidden of [
      secretToken, secretPrompt, sensitivePresetName, 'private-agent-desc', 'openai/gpt-5', configFile, root,
    ]) {
      assert.equal(res.text.includes(forbidden), false, `status leaked ${forbidden}`);
    }

    // Save a draft for the current target and refresh via POST /status.
    const snapshot = await configSnapshot(context.baseUrl);
    const plain = snapshot.groups.find(group => group.name === 'plain');
    const savedDraft = await call(context.baseUrl, 'POST', '/drafts', {
      body: {
        targetPath: snapshot.target.path,
        baseHash: snapshot.baseHash,
        originals: [{ path: plain.path, models: plain.models }],
        changes: [{ path: plain.path, models: [{ id: 'openai/gpt-6', variant: '' }] }],
      },
    });
    assert.equal(savedDraft.status, 200);

    const refreshed = await call(context.baseUrl, 'POST', '/status?locale=en', { body: { id: 'refresh' } });
    assert.equal(refreshed.status, 200);
    const refreshedView = assertValidStatusView(refreshed.body);
    assert.equal(refreshedView.summary, 'OMOS · Draft pending');
    const pendingDrafts = refreshedView.rows.find(row => row.id === 'drafts');
    assert.equal(pendingDrafts.dot, 'warning');
    assert.equal(pendingDrafts.value, '1 pending');
    assert.equal(refreshed.text.includes(sensitivePresetName), false);
    assert.equal(refreshed.text.includes(snapshot.target.path), false);
    assert.equal(refreshed.text.includes(savedDraft.body.draft.id), false);

    // Unknown action returns 400 with message; unsupported method returns 405.
    const unknownAction = await call(context.baseUrl, 'POST', '/status', { body: { id: 'unknown' } });
    assert.equal(unknownAction.status, 400);
    assert.equal(typeof unknownAction.body.message, 'string');
    const badMethod = await call(context.baseUrl, 'PUT', '/status');
    assert.equal(badMethod.status, 405);

    assert.equal(cliCalls, 0);
  } finally {
    await context.close();
  }
});

test('GET /status neither creates settings.json nor freezes default-file discovery', async () => {
  const root = makeRoot('status-readonly-settings');
  const env = makeEnv(root);
  const settingsFile = path.join(env.OPENCHAMBER_SERVICE_DATA_DIR, 'settings.json');
  const jsonPath = path.join(root, 'xdg', 'opencode', 'oh-my-opencode-slim.json');
  const context = await startService(env);
  try {
    // Polling /status while neither JSONC nor JSON exists must not write settings.json.
    const before = await call(context.baseUrl, 'GET', '/status');
    assert.equal(before.status, 200);
    assert.equal(assertValidStatusView(before.body).summary, 'OMOS · Config missing');
    assert.equal(fs.existsSync(settingsFile), false, 'status probe must not create settings.json');

    // Creating the fallback .json file afterwards is discovered dynamically by both /status and /settings.
    writeFile(jsonPath, '{ "presets": { "default": { "worker": { "model": "openai/gpt-5" } } } }\n');
    const after = await call(context.baseUrl, 'GET', '/status');
    assert.equal(after.status, 200);
    assert.equal(assertValidStatusView(after.body).summary, 'OMOS · Ready');
    assert.equal(fs.existsSync(settingsFile), false, 'status probe must still not write settings.json');

    const settings = await call(context.baseUrl, 'GET', '/settings');
    assert.equal(settings.status, 200);
    assert.equal(settings.body.settings.configFile, jsonPath);

    // Once initialized via /settings, creating a .jsonc file later must not make /status diverge from the editor's cached .json target.
    const jsoncPath = path.join(root, 'xdg', 'opencode', 'oh-my-opencode-slim.jsonc');
    writeFile(jsoncPath, '{ "presets": broken');
    const aligned = await call(context.baseUrl, 'GET', '/status');
    assert.equal(aligned.status, 200);
    assert.equal(assertValidStatusView(aligned.body).summary, 'OMOS · Ready');
  } finally {
    await context.close();
  }
});

test('GET /status handles missing, invalid, missing active preset, and corrupt drafts safely', async () => {
  const root = makeRoot('status-edge');
  const env = makeEnv(root);
  const configFile = settingsFor(env).configFile;
  const context = await startService(env);
  try {
    // Missing config
    const missing = await call(context.baseUrl, 'GET', '/status');
    assert.equal(missing.status, 200);
    const missingView = assertValidStatusView(missing.body);
    assert.equal(missingView.summary, 'OMOS · Config missing');
    assert.equal(missingView.rows.find(row => row.id === 'config').dot, 'warning');
    assert.ok(missingView.rows.some(row => row.id === 'config-hint' && row.kind === 'note'));
    assert.equal(missing.text.includes(configFile), false);

    // Invalid JSONC
    writeFile(configFile, '{ "presets": broken');
    const broken = await call(context.baseUrl, 'GET', '/status');
    assert.equal(broken.status, 200);
    const brokenView = assertValidStatusView(broken.body);
    assert.equal(brokenView.summary, 'OMOS · Config error');
    assert.equal(brokenView.rows.find(row => row.id === 'config').dot, 'error');
    assert.equal(brokenView.rows.find(row => row.id === 'config').value, 'Invalid JSONC');

    // Preset name with path/placeholder is never echoed
    writeFile(configFile, JSON.stringify({
      preset: '../${env:SECRET}/preset',
      presets: { '../${env:SECRET}/preset': { worker: { model: 'openai/gpt-5' } } },
    }));
    const unsafePreset = await call(context.baseUrl, 'GET', '/status');
    assert.equal(unsafePreset.status, 200);
    const unsafeView = assertValidStatusView(unsafePreset.body);
    assert.deepEqual(unsafeView.rows.find(row => row.id === 'presets').badge, { label: 'Active set', tone: 'info' });
    assert.equal(unsafePreset.text.includes('SECRET'), false);

    // Active preset pointing to nonexistent preset (including trailing-space mismatch) reports Active missing
    writeFile(configFile, JSON.stringify({
      preset: 'gone',
      presets: { real: { worker: { model: 'openai/gpt-5' } } },
    }));
    const absentPreset = await call(context.baseUrl, 'GET', '/status');
    const absentView = assertValidStatusView(absentPreset.body);
    assert.deepEqual(absentView.rows.find(row => row.id === 'presets').badge, { label: 'Active missing', tone: 'warning' });

    writeFile(configFile, JSON.stringify({
      preset: 'team ',
      presets: { team: { worker: { model: 'openai/gpt-5' } } },
    }));
    const paddedPreset = await call(context.baseUrl, 'GET', '/status');
    const paddedView = assertValidStatusView(paddedPreset.body);
    assert.deepEqual(paddedView.rows.find(row => row.id === 'presets').badge, { label: 'Active missing', tone: 'warning' });
  } finally {
    await context.close();
  }

  // Corrupt drafts store on startup still produces HTTP 200 valid GuestStatusView
  const corruptRoot = makeRoot('status-corrupt-drafts');
  const corruptEnv = makeEnv(corruptRoot);
  standardConfig(corruptRoot);
  fs.mkdirSync(corruptEnv.OPENCHAMBER_SERVICE_DATA_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(corruptEnv.OPENCHAMBER_SERVICE_DATA_DIR, 'drafts.json'), '{not-json');
  const corruptContext = await startService(corruptEnv);
  try {
    const corruptDrafts = await call(corruptContext.baseUrl, 'GET', '/status');
    assert.equal(corruptDrafts.status, 200);
    const corruptView = assertValidStatusView(corruptDrafts.body);
    assert.equal(corruptView.summary, 'OMOS · Draft error');
    assert.equal(corruptView.rows.find(row => row.id === 'drafts').dot, 'error');
  } finally {
    await corruptContext.close();
  }
});

test('GET /status does not pin targetResolver before /config opens', async () => {
  const root = makeRoot('status-symlink');
  const env = makeEnv(root);
  const first = writeFile(path.join(root, 'first.jsonc'), SAMPLE_CONFIG);
  const second = writeFile(path.join(root, 'second.jsonc'), SAMPLE_CONFIG.replace('gpt-5', 'gpt-6'));
  const link = settingsFor(env).configFile;
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(first, link);

  const context = await startService(env);
  try {
    const statusRes = await call(context.baseUrl, 'GET', '/status');
    assert.equal(statusRes.status, 200);
    assertValidStatusView(statusRes.body);

    // Retarget symlink BEFORE /config has ever been loaded: /config should resolve cleanly to second.
    fs.unlinkSync(link);
    fs.symlinkSync(second, link);
    const cfg = await call(context.baseUrl, 'GET', '/config');
    assert.equal(cfg.status, 200);
    assert.equal(cfg.body.target.path, fs.realpathSync(second));
  } finally {
    await context.close();
  }
});

test('serviceHost.needsConfiguration reports missing/invalid config, deduplicates, serializes delayed updates, and retries after rejection', async () => {
  const root = makeRoot('needs-config');
  const env = makeEnv(root);
  const configFile = settingsFor(env).configFile;
  const mock = makeMockServiceHost();
  const context = await startService(env, { serviceHost: mock.host });
  try {
    // /health never touches settings or reports needsConfiguration
    assert.equal((await call(context.baseUrl, 'GET', '/health')).status, 200);
    assert.deepEqual(mock.needsConfig, []);

    // Missing file on /config reports needsConfiguration, while /settings remains openable
    assert.equal((await call(context.baseUrl, 'GET', '/config')).status, 404);
    await waitFor(() => mock.needsConfig.length === 1, { label: 'missing config report' });
    assert.match(mock.needsConfig[0], /missing/i);
    assert.equal(mock.needsConfig[0].includes(configFile), false);
    assert.equal((await call(context.baseUrl, 'GET', '/settings')).status, 200);

    // Repeated /status and /config reads while still missing are deduplicated
    await call(context.baseUrl, 'GET', '/status');
    await call(context.baseUrl, 'GET', '/config');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(mock.needsConfig.length, 1);

    // Invalid file updates message
    writeFile(configFile, '{ broken');
    assert.equal((await call(context.baseUrl, 'GET', '/config')).status, 422);
    await waitFor(() => mock.needsConfig.length === 2, { label: 'invalid config report' });
    assert.match(mock.needsConfig[1], /JSONC/i);

    // Writing a valid file and loading clears with null
    standardConfig(root);
    assert.equal((await call(context.baseUrl, 'GET', '/config')).status, 200);
    await waitFor(() => mock.needsConfig.length === 3, { label: 'cleared needsConfiguration' });
    assert.equal(mock.needsConfig[2], null);

    // Subsequent reads stay deduplicated
    await call(context.baseUrl, 'GET', '/status');
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(mock.needsConfig.length, 3);
  } finally {
    await context.close();
  }

  // Serialized delivery: a slow missing-file notification cannot overtake a later recovery clear,
  // and a rejected notification is retried on the next check.
  const serialRoot = makeRoot('needs-config-serial');
  const serialEnv = makeEnv(serialRoot);
  const delivered = [];
  let inFlightCount = 0;
  let maxConcurrent = 0;
  let releaseFirst;
  let callIndex = 0;
  const serialContext = await startService(serialEnv, {
    serviceHost: {
      async emit() { return { delivered: true }; },
      async needsConfiguration(message) {
        callIndex += 1;
        inFlightCount += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlightCount);
        try {
          if (callIndex === 1) {
            await new Promise(resolve => { releaseFirst = resolve; });
          }
          if (callIndex === 2) {
            throw new ServiceHostError('temporary callback failure', 'HOST_UNAVAILABLE', 0);
          }
          delivered.push(message);
          return { saved: true };
        } finally {
          inFlightCount -= 1;
        }
      },
    },
  });
  try {
    assert.equal((await call(serialContext.baseUrl, 'GET', '/status')).status, 200);
    await waitFor(() => typeof releaseFirst === 'function', { label: 'first slow notification started' });

    // Config recovers while the missing-file notification is still in flight.
    standardConfig(serialRoot);
    assert.equal((await call(serialContext.baseUrl, 'GET', '/config')).status, 200);
    assert.equal(maxConcurrent, 1, 'recovery clear must wait for in-flight notification');

    // Release call 1 (missing). Call 2 (null) runs next and rejects.
    releaseFirst();
    await waitFor(() => callIndex === 2 && inFlightCount === 0, { label: 'rejected clear attempt' });
    assert.equal(maxConcurrent, 1);
    assert.equal(delivered.length, 1);
    assert.match(delivered[0], /missing/i);

    // Next check retries null because rejection did not advance acknowledged state.
    assert.equal((await call(serialContext.baseUrl, 'GET', '/status')).status, 200);
    await waitFor(() => delivered.length === 2, { label: 'retried clear delivery' });
    assert.equal(delivered[1], null);
  } finally {
    await serialContext.close();
  }
});

test('serviceHost.emit pushes bounded catalog-updated events on scan completion and failure', async () => {
  const root = makeRoot('catalog-push');
  const env = makeEnv(root);
  standardConfig(root);
  const mock = makeMockServiceHost();
  const pending = [];
  const context = await startService(env, {
    serviceHost: mock.host,
    logger: () => {},
    execFileImpl(_bin, _args, _options, callback) {
      pending.push(callback);
      return { kill() {} };
    },
  });
  try {
    const initial = await call(context.baseUrl, 'GET', '/models');
    assert.equal(initial.status, 200);
    assert.equal(initial.body.state, 'loading');
    assert.equal(initial.body.pushAvailable, true);
    assert.equal(pending.length, 1);

    // Complete scan -> emits bounded catalog-updated without flat list
    pending[0](null, 'openai/gpt-5\nanthropic/claude-sonnet-4\n');
    await waitFor(() => mock.emits.length === 1, { label: 'catalog ready push' });
    assert.equal(mock.emits[0].topic, 'catalog-updated');
    assert.equal(mock.emits[0].data.state, 'ready');
    assert.equal(mock.emits[0].data.count, 2);
    assert.equal(mock.emits[0].data.hasError, false);
    assert.equal(typeof mock.emits[0].data.generation, 'string');
    assert.equal('flat' in mock.emits[0].data, false, 'event payload stays bounded');

    // Trigger refresh and fail it -> emits catalog-updated with state error
    const refreshing = await call(context.baseUrl, 'POST', '/models/refresh', { body: {} });
    assert.equal(refreshing.body.state, 'loading');
    assert.equal(pending.length, 2);
    const err = Object.assign(new Error('failed'), { code: 2 });
    pending[1](err, '', 'raw stderr secret');
    await waitFor(() => mock.emits.length === 2, { label: 'catalog error push' });
    assert.equal(mock.emits[1].topic, 'catalog-updated');
    assert.equal(mock.emits[1].data.state, 'error');
    assert.equal(mock.emits[1].data.hasError, true);
    assert.equal(JSON.stringify(mock.emits[1]).includes('raw stderr secret'), false);
  } finally {
    await context.close();
  }
});

test('catalog push degrades gracefully when host IPC env vars are absent or callback rejects', async () => {
  const root = makeRoot('catalog-no-push');
  const env = makeEnv(root);
  standardConfig(root);
  const pending = [];
  const noIpc = await startService(env, {
    logger: () => {},
    execFileImpl(_bin, _args, _options, callback) {
      pending.push(callback);
      return { kill() {} };
    },
  });
  try {
    const res = await call(noIpc.baseUrl, 'GET', '/models');
    assert.equal(res.status, 200);
    assert.equal(res.body.pushAvailable, false);
    pending[0](null, 'openai/gpt-5\n');
    await waitFor(async () => (await call(noIpc.baseUrl, 'GET', '/models')).body.state === 'ready',
      { label: 'ready without ipc' });
  } finally {
    await noIpc.close();
  }

  // Real createServiceHost wired against a local mock OpenChamber callback server that refuses panels.emit
  const refusedCalls = [];
  const refusingServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      refusedCalls.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(501, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'UNSUPPORTED', message: 'Not implemented' } }));
    });
  });
  await new Promise(resolve => refusingServer.listen(0, '127.0.0.1', resolve));
  const refusingPort = refusingServer.address().port;
  const refusedRoot = makeRoot('catalog-refused-callback');
  const refusedEnv = makeEnv(refusedRoot, { OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${refusingPort}` });
  standardConfig(refusedRoot);
  const refusedPending = [];
  const withRefusedIpc = await startService(refusedEnv, {
    logger: () => {},
    execFileImpl(_bin, _args, _options, callback) {
      refusedPending.push(callback);
      return { kill() {} };
    },
  });
  try {
    const first = await call(withRefusedIpc.baseUrl, 'GET', '/models');
    assert.equal(first.body.pushAvailable, true);
    refusedPending[0](null, 'openai/gpt-5\n');
    await waitFor(() => refusedCalls.some(c => c.method === 'panels.emit'), { label: 'refused emit attempted' });
    const afterRefusal = await waitFor(async () => {
      const check = await call(withRefusedIpc.baseUrl, 'GET', '/models');
      return check.body.pushAvailable === false ? check.body : null;
    }, { label: 'pushAvailable flips false after callback refusal' });
    assert.equal(afterRefusal.state, 'ready');
    assert.equal(afterRefusal.pushAvailable, false);
  } finally {
    await withRefusedIpc.close();
    await new Promise(resolve => refusingServer.close(resolve));
  }

  // Real createServiceHost wired against a healthy local mock OpenChamber callback server
  const calls = [];
  const callbackServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      calls.push({
        path: req.url,
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { delivered: true, saved: true, settings: {}, locale: 'en-US' } }));
    });
  });
  await new Promise(resolve => callbackServer.listen(0, '127.0.0.1', resolve));
  const { port } = callbackServer.address();
  const root2 = makeRoot('catalog-real-callback');
  const env2 = makeEnv(root2, { OPENCHAMBER_HOST_CALLBACK_URL: `http://127.0.0.1:${port}` });
  const pending2 = [];
  const withIpc = await startService(env2, {
    logger: () => {},
    execFileImpl(_bin, _args, _options, callback) {
      pending2.push(callback);
      return { kill() {} };
    },
  });
  try {
    // Trigger needsConfiguration (missing file) and catalog push over real HTTP callback
    assert.equal((await call(withIpc.baseUrl, 'GET', '/status')).status, 200);
    const loading = await call(withIpc.baseUrl, 'GET', '/models');
    assert.equal(loading.body.pushAvailable, true);
    pending2[0](null, 'openai/gpt-5\n');
    await waitFor(() => calls.some(c => c.body.method === 'panels.emit')
      && calls.some(c => c.body.method === 'status.set'), { label: 'real serviceHost HTTP callbacks' });
    const emitCall = calls.find(c => c.body.method === 'panels.emit');
    assert.equal(emitCall.path, '/service/call');
    assert.equal(emitCall.body.input.topic, 'catalog-updated');
    const statusCall = calls.find(c => c.body.method === 'status.set');
    assert.match(statusCall.body.input.needsConfiguration, /missing/i);
  } finally {
    await withIpc.close();
    await new Promise(resolve => callbackServer.close(resolve));
  }
});

test('GET and POST /settings report customModelContext accurately for OpenChamber picker gating', async () => {
  const root = makeRoot('custom-context');
  const env = makeEnv(root);
  standardConfig(root);
  const context = await startService(env);
  try {
    const initial = await call(context.baseUrl, 'GET', '/settings');
    assert.equal(initial.status, 200);
    assert.equal(initial.body.customModelContext, false);

    // Changing only configFile keeps customModelContext false
    const otherFile = path.join(root, 'custom.jsonc');
    writeFile(otherFile, SAMPLE_CONFIG);
    const onlyConfig = await call(context.baseUrl, 'POST', '/settings', {
      body: { ...initial.body.settings, configFile: otherFile },
    });
    assert.equal(onlyConfig.status, 200);
    assert.equal(onlyConfig.body.customModelContext, false);

    // Custom opencodeBin -> true
    const customBin = await call(context.baseUrl, 'POST', '/settings', {
      body: { ...initial.body.settings, opencodeBin: '/usr/local/bin/opencode-custom' },
    });
    assert.equal(customBin.body.customModelContext, true);

    // Custom opencodeConfigDir -> true
    const customConfigDir = await call(context.baseUrl, 'POST', '/settings', {
      body: { ...initial.body.settings, opencodeConfigDir: path.join(root, 'oc-cfg') },
    });
    assert.equal(customConfigDir.body.customModelContext, true);

    // Custom modelCwd -> true
    const customCwd = await call(context.baseUrl, 'POST', '/settings', {
      body: { ...initial.body.settings, modelCwd: path.join(root, 'workspace') },
    });
    assert.equal(customCwd.body.customModelContext, true);

    // Reverting to default context -> false
    const reverted = await call(context.baseUrl, 'POST', '/settings', {
      body: initial.body.settings,
    });
    assert.equal(reverted.body.customModelContext, false);
  } finally {
    await context.close();
  }
});
