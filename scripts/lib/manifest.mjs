// The one identity this package is allowed to have. Kept in one place so the
// packager, the release script and the tests cannot drift from CONTRACT.md.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const PACKAGE_NAME = 'omos-queues-extension';
export const EXTENSION_ID = 'omos-queues';
export const DISPLAY_NAME = 'OMOS queues';
export const PANEL_ICON = 'icon.svg';
export const API_VERSION = 1;
export const ENGINE = '>=2.7.1';
export const SDK_VERSION = '2.11.1';
export const JSONC_PARSER_VERSION = '3.3.1';
export const PAGE_ENTRY = 'page/index.html';
export const PAGE_TITLE = 'OMOS queues';
export const SERVICE_ENTRY = 'service/main.js';
export const SERVICE_RUNTIME = 'host';
export const SERVICE_PERMISSIONS = Object.freeze({ exec: ['opencode'] });
export const STATUS_SECTION_PATH = '/status';
export const STATUS_SECTION_INTERVAL = 30000;
export const STATUS_SECTION_TITLE = 'OMOS queues';
export const NATIVE_SETTINGS_SECTION_TITLE = 'OMOS configuration';
export const NATIVE_SETTINGS_FIELD_IDS = Object.freeze([
  'config-path',
  'opencode-binary',
  'server-cwd',
  'opencode-config-dir',
  'prefer-host-picker',
]);
export const CONTRIBUTION_KEYS = Object.freeze(['panel', 'page', 'service', 'statusSection', 'settings']);
export const BUILD_SCRIPTS = Object.freeze([
  'build', 'build:page', 'build:service', 'check', 'check:sdk', 'check:syntax', 'package', 'test',
]);

const SETTING_ID = /^[a-z][a-z0-9-]*$/;
const SETTING_ID_MAX = 64;
const SETTING_LABEL_MAX = 120;
const SETTING_DESCRIPTION_MAX = 500;
const SETTING_TEXT_DEFAULT_MAX = 2000;
const SETTING_SECTIONS_MAX = 8;
const SETTING_FIELDS_PER_SECTION_MAX = 32;
const SETTING_FIELDS_TOTAL_MAX = 64;
const SETTING_SELECT_OPTIONS_MAX = 50;
const RESERVED_SETTING_IDS = new Set(['constructor', 'prototype']);

/** Validate contributes.settings against OpenChamber settings-schemas.ts rules. */
export function settingsSchemaProblems(sections) {
  const problems = [];
  if (!Array.isArray(sections) || sections.length < 1 || sections.length > SETTING_SECTIONS_MAX) {
    problems.push(`contributes.settings must list 1 to ${SETTING_SECTIONS_MAX} sections.`);
    return problems;
  }
  const seenIds = new Set();
  for (const [sectionIndex, section] of sections.entries()) {
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      problems.push(`contributes.settings[${sectionIndex}] must be an object.`);
      continue;
    }
    const sectionKeys = Object.keys(section).sort();
    if (!same(sectionKeys, ['fields', 'title'])) {
      problems.push(`contributes.settings[${sectionIndex}] must declare only title and fields.`);
    }
    const title = typeof section.title === 'string' ? section.title.trim() : '';
    if (!title || title.length > SETTING_LABEL_MAX) {
      problems.push(`contributes.settings[${sectionIndex}].title must be 1 to ${SETTING_LABEL_MAX} characters.`);
    }
    if (!Array.isArray(section.fields) || section.fields.length < 1 || section.fields.length > SETTING_FIELDS_PER_SECTION_MAX) {
      problems.push(`contributes.settings[${sectionIndex}].fields must list 1 to ${SETTING_FIELDS_PER_SECTION_MAX} fields.`);
      continue;
    }
    for (const [fieldIndex, field] of section.fields.entries()) {
      const prefix = `contributes.settings[${sectionIndex}].fields[${fieldIndex}]`;
      if (!field || typeof field !== 'object' || Array.isArray(field)) {
        problems.push(`${prefix} must be an object.`);
        continue;
      }
      if (typeof field.id !== 'string' || !SETTING_ID.test(field.id)
        || field.id.length > SETTING_ID_MAX || RESERVED_SETTING_IDS.has(field.id)) {
        problems.push(`${prefix}.id must match /^[a-z][a-z0-9-]*$/ (max ${SETTING_ID_MAX}, not reserved).`);
      } else if (seenIds.has(field.id)) {
        problems.push(`${prefix}.id "${field.id}" must be unique across sections.`);
      } else {
        seenIds.add(field.id);
      }
      const label = typeof field.label === 'string' ? field.label.trim() : '';
      if (!label || label.length > SETTING_LABEL_MAX) {
        problems.push(`${prefix}.label must be 1 to ${SETTING_LABEL_MAX} characters.`);
      }
      if (field.description !== undefined) {
        const description = typeof field.description === 'string' ? field.description.trim() : '';
        if (!description || description.length > SETTING_DESCRIPTION_MAX) {
          problems.push(`${prefix}.description must be 1 to ${SETTING_DESCRIPTION_MAX} characters.`);
        }
      }
      if (field.type === 'text') {
        const allowed = ['id', 'label', 'description', 'type', 'secret', 'default'];
        if (Object.keys(field).some(key => !allowed.includes(key))) {
          problems.push(`${prefix} has unsupported text field keys.`);
        }
        if (field.secret !== undefined && field.secret !== true) {
          problems.push(`${prefix}.secret must be true or omitted.`);
        }
        if (field.default !== undefined && (typeof field.default !== 'string' || field.default.length > SETTING_TEXT_DEFAULT_MAX)) {
          problems.push(`${prefix}.default must be a string up to ${SETTING_TEXT_DEFAULT_MAX} characters.`);
        }
        if (field.secret === true && field.default !== undefined) {
          problems.push(`${prefix}: secret text fields cannot declare a default.`);
        }
      } else if (field.type === 'boolean') {
        const allowed = ['id', 'label', 'description', 'type', 'default'];
        if (Object.keys(field).some(key => !allowed.includes(key))) {
          problems.push(`${prefix} has unsupported boolean field keys.`);
        }
        if (field.default !== undefined && typeof field.default !== 'boolean') {
          problems.push(`${prefix}.default must be a boolean.`);
        }
      } else if (field.type === 'select') {
        const allowed = ['id', 'label', 'description', 'type', 'options', 'default'];
        if (Object.keys(field).some(key => !allowed.includes(key))) {
          problems.push(`${prefix} has unsupported select field keys.`);
        }
        if (!Array.isArray(field.options) || field.options.length < 1 || field.options.length > SETTING_SELECT_OPTIONS_MAX) {
          problems.push(`${prefix}.options must list 1 to ${SETTING_SELECT_OPTIONS_MAX} options.`);
        } else {
          const values = new Set();
          for (const option of field.options) {
            if (!option || typeof option !== 'object' || Array.isArray(option)
              || !same(Object.keys(option).sort(), ['label', 'value'])
              || typeof option.value !== 'string' || !option.value.trim() || option.value.trim().length > SETTING_LABEL_MAX
              || typeof option.label !== 'string' || !option.label.trim() || option.label.trim().length > SETTING_LABEL_MAX) {
              problems.push(`${prefix}.options entries must be { value, label } with 1 to ${SETTING_LABEL_MAX} chars.`);
              break;
            }
            if (values.has(option.value)) {
              problems.push(`${prefix}.options values must be unique.`);
              break;
            }
            values.add(option.value);
          }
          if (field.default !== undefined && (typeof field.default !== 'string' || !values.has(field.default))) {
            problems.push(`${prefix}.default must match one of the select option values.`);
          }
        }
      } else {
        problems.push(`${prefix}.type must be text, boolean or select.`);
      }
    }
  }
  if (seenIds.size > SETTING_FIELDS_TOTAL_MAX) {
    problems.push(`contributes.settings must declare at most ${SETTING_FIELDS_TOTAL_MAX} fields total.`);
  }
  return problems;
}

const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

/** Problems with the manifest identity, as human-readable strings. */
export function manifestProblems(document) {
  const problems = [];
  const add = (condition, message) => {
    if (!condition) problems.push(message);
  };
  add(document.name === PACKAGE_NAME, `package.json name must be ${PACKAGE_NAME}.`);
  // The version in package.json is canonical: it names the archive, the receipt
  // and the release tag, so a bump is packaging, not identity drift. The SDK
  // schema already requires semver.
  add(document.private === true, 'package.json must stay private.');
  add(document.type === 'module', 'package.json type must be "module".');

  const manifest = document.openchamber;
  add(Boolean(manifest && typeof manifest === 'object' && !Array.isArray(manifest)),
    'package.json needs an openchamber manifest block.');
  if (!manifest || typeof manifest !== 'object') return problems;

  add(manifest.apiVersion === API_VERSION, `openchamber.apiVersion must be ${API_VERSION}.`);
  add(same(manifest.engines, { openchamber: ENGINE }), `openchamber.engines must be {"openchamber":"${ENGINE}"}.`);

  const contributes = manifest.contributes ?? {};
  const keys = Object.keys(contributes).sort();
  add(same(keys, [...CONTRIBUTION_KEYS].sort()),
    `contributes must declare panel, page, service, statusSection and settings only (found: ${keys.join(', ') || 'none'}).`);

  const panel = contributes.panel ?? {};
  add(same(Object.keys(panel).sort(), ['icon', 'id', 'name']),
    'contributes.panel is identity only: id, name and icon, with no entry.');
  add(panel.id === EXTENSION_ID, `contributes.panel.id must be ${EXTENSION_ID}.`);
  add(panel.name === DISPLAY_NAME, `contributes.panel.name must be "${DISPLAY_NAME}".`);
  add(panel.icon === PANEL_ICON, `contributes.panel.icon must be "${PANEL_ICON}".`);

  add(same(contributes.page, { entry: PAGE_ENTRY, title: PAGE_TITLE, mobile: true }),
    `contributes.page must be {"entry":"${PAGE_ENTRY}","title":"${PAGE_TITLE}","mobile":true}.`);

  const service = contributes.service ?? {};
  add(same(Object.keys(service).sort(), ['entry', 'permissions', 'runtime']),
    'contributes.service may declare entry, runtime and permissions only.');
  add(service.entry === SERVICE_ENTRY, `contributes.service.entry must be ${SERVICE_ENTRY}.`);
  add(service.runtime === SERVICE_RUNTIME, 'contributes.service.runtime must be "host".');
  add(same(service.permissions, SERVICE_PERMISSIONS),
    'contributes.service.permissions must be exactly {"exec":["opencode"]}.');

  const statusSection = contributes.statusSection;
  add(same(statusSection, {
    source: { path: STATUS_SECTION_PATH, interval: STATUS_SECTION_INTERVAL },
    title: STATUS_SECTION_TITLE,
  }), `contributes.statusSection must be {"source":{"path":"${STATUS_SECTION_PATH}","interval":${STATUS_SECTION_INTERVAL}},"title":"${STATUS_SECTION_TITLE}"}.`);

  const settingsProblems = settingsSchemaProblems(contributes.settings);
  problems.push(...settingsProblems);
  if (settingsProblems.length === 0) {
    const sections = contributes.settings;
    add(sections.length === 1 && sections[0].title === NATIVE_SETTINGS_SECTION_TITLE,
      `contributes.settings must declare one "${NATIVE_SETTINGS_SECTION_TITLE}" section.`);
    const fieldIds = sections[0]?.fields?.map(field => field.id) ?? [];
    add(same(fieldIds, [...NATIVE_SETTINGS_FIELD_IDS]),
      `contributes.settings fields must be exactly ${NATIVE_SETTINGS_FIELD_IDS.join(', ')}.`);
    const pickerField = sections[0]?.fields?.find(field => field.id === 'prefer-host-picker');
    add(pickerField?.type === 'boolean' && pickerField?.default === false,
      'contributes.settings prefer-host-picker must be a boolean defaulting to false.');
  }

  const scripts = document.scripts ?? {};
  for (const name of BUILD_SCRIPTS) add(typeof scripts[name] === 'string' && scripts[name].length > 0,
    `package.json scripts.${name} is required.`);
  add(/^node --test "test\/backend\/\*\.test\.mjs" "test\/page\/\*\.test\.mjs" "test\/packaging\/\*\.test\.mjs"$/
    .test(scripts.test ?? ''),
  'scripts.test must run node --test over the backend, page and packaging test files.');
  add(/\bcheck:syntax\b/.test(scripts.check ?? '') && /\btest\b/.test(scripts.check ?? '')
    && /\bcheck:sdk\b/.test(scripts.check ?? '') && /\bpackage\b/.test(scripts.check ?? '')
    && /\bbuild\b/.test(scripts.check ?? ''),
  'scripts.check must run build, check:syntax, test, check:sdk and package.');
  add(/bundle-guest\.ts\s+src\/page\/main\.js\s+page\/main\.js$/.test(scripts['build:page'] ?? ''),
    'scripts.build:page must bundle src/page/main.js to page/main.js with the SDK bundler.');
  add(/^mkdir -p service && bun scripts\/build-service\.mjs$/.test(scripts['build:service'] ?? ''),
    'scripts.build:service must run the project service build wrapper (bun scripts/build-service.mjs).');
  add(/check-guest\.ts\s+\.$/.test(scripts['check:sdk'] ?? ''),
    'scripts.check:sdk must run the SDK check-guest.ts checker.');

  const dependencies = document.dependencies ?? {};
  add(same(dependencies, { '@openchamber/sdk': SDK_VERSION, 'jsonc-parser': JSONC_PARSER_VERSION }),
    `dependencies must be exactly @openchamber/sdk ${SDK_VERSION} and jsonc-parser ${JSONC_PARSER_VERSION}.`);
  add(document.devDependencies === undefined || Object.keys(document.devDependencies).length === 0,
    'No devDependencies: the package uses Node built-ins only.');
  return problems;
}

/** Read package.json, validate it through the SDK schema and this identity. */
export async function readManifest(root) {
  const file = path.join(root, 'package.json');
  const text = await readFile(file, 'utf8');
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw new Error('package.json is not valid JSON.');
  }
  const { parseManifestJson } = await import('@openchamber/sdk/schemas');
  const parsed = parseManifestJson(text);
  if (!parsed.ok) throw new Error(`package.json: ${parsed.code}: ${parsed.message}`);
  const problems = manifestProblems(document);
  if (problems.length > 0) throw new Error(`package.json identity:\n- ${problems.join('\n- ')}`);
  return { text, document, manifest: parsed.manifest, version: document.version };
}
