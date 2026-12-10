// SCRUM-31 (UI-02): the web app exists in English and German. All texts are in
// public/i18n.js; these tests make sure none is missing in either language.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { OVERALL_STATUSES } from '../src/overall-status.js';

const source = readFileSync(new URL('../public/i18n.js', import.meta.url), 'utf8');
const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

// Runs public/i18n.js like a browser with the given browser language would.
function loadI18n(language) {
  const window = {};
  const document = { documentElement: {} };
  vm.runInNewContext(source, { window, document, navigator: { language } });
  return { ...window.i18n, htmlLang: document.documentElement.lang };
}

const { TEXTS } = loadI18n('en');

// Every key path of a text tree, e.g. 'startCheck.errors.INVALID_VAT'.
function paths(tree, prefix = '') {
  return Object.entries(tree).flatMap(([key, value]) =>
    value && typeof value === 'object' && !Array.isArray(value) ? paths(value, `${prefix}${key}.`) : [`${prefix}${key}`],
  );
}

const at = (tree, path) => path.split('.').reduce((node, key) => node?.[key], tree);

test('every English text also has a German text, and the other way round', () => {
  const en = paths(TEXTS.en);
  const de = paths(TEXTS.de);
  assert.deepEqual(en.filter((p) => !de.includes(p)), [], 'missing in German');
  assert.deepEqual(de.filter((p) => !en.includes(p)), [], 'missing in English');
});

test('each text has the same form in both languages and is not empty', () => {
  for (const path of paths(TEXTS.en)) {
    const en = at(TEXTS.en, path);
    const de = at(TEXTS.de, path);
    assert.equal(typeof de, typeof en, path);
    if (typeof en === 'function') {
      // same values filled in, e.g. (id) => `…${id}…`
      assert.equal(de.length, en.length, path);
      const args = [{ firstName: 'Anna', lastName: 'Muster' }, 'X'].slice(0, en.length);
      assert.ok(de(...args).trim(), path);
    } else if (Array.isArray(en)) {
      assert.equal(de.length, en.length, path);
    } else {
      assert.ok(en.trim() && de.trim(), path);
    }
  }
});

test('German is used for any German browser language, otherwise English', () => {
  for (const language of ['de', 'de-AT', 'de-DE', 'DE-ch']) assert.equal(loadI18n(language).lang, 'de', language);
  for (const language of ['en', 'en-US', 'fr-FR', 'it', '']) assert.equal(loadI18n(language).lang, 'en', language);
  const de = loadI18n('de-AT');
  assert.equal(de.htmlLang, 'de');
  assert.equal(de.t, de.TEXTS.de);
});

// The values the database allows (migrations), so a new one cannot be added
// without a word for it in both languages.
function allowedValues(file, column) {
  const sql = read(`migrations/${file}`);
  const match = new RegExp(`${column}\\s+TEXT[^\\n]*CHECK \\(${column} IN \\(([^)]*)\\)`, 'g');
  return [...sql.matchAll(match)].flatMap((m) => m[1].match(/'[^']+'/g).map((v) => v.slice(1, -1)));
}

test('every result state is shown as a word in both languages', () => {
  const states = allowedValues('0006_not_applicable_state.sql', 'state');
  assert.deepEqual(states, ['VALID', 'INVALID', 'NOT_FOUND', 'UNAVAILABLE', 'NOT_APPLICABLE']);
  for (const lang of ['en', 'de']) {
    assert.deepEqual(Object.keys(TEXTS[lang].states).sort(), [...states].sort(), lang);
    assert.deepEqual(Object.keys(TEXTS[lang].overallStatuses).sort(), [...OVERALL_STATUSES].sort(), lang);
  }
  assert.equal(TEXTS.de.states.NOT_FOUND, 'Nicht gefunden');
});

test('every status of a request, user and token and every role has a word', () => {
  const statuses = allowedValues('0001_initial_schema.sql', 'status');
  const roles = allowedValues('0001_initial_schema.sql', 'role');
  for (const lang of ['en', 'de']) {
    for (const status of statuses) assert.ok(TEXTS[lang].statuses[status], `${lang} ${status}`);
    for (const role of roles) assert.ok(TEXTS[lang].roles[role], `${lang} ${role}`);
  }
});

test('every field the API sends for requests, users and tokens has a heading', () => {
  // e.g. "overallStatus: row.summary," or "requestedBy: `${row.first_name} …`," in src/tenant.js
  const fields = ['src/tenant.js', 'src/check-request.js']
    .flatMap((file) => [...read(file).matchAll(/^\s+(\w+): (?:`\$\{)?(?:row|request)\.\w+/gm)].map((m) => m[1]));
  assert.ok(fields.includes('overallStatus') && fields.includes('requestedBy'));
  for (const field of new Set(fields)) {
    assert.ok(TEXTS.en.fields[field] && TEXTS.de.fields[field], field);
  }
});

const pages = [
  ...readdirSync(new URL('../public', import.meta.url)).filter((f) => f.endsWith('.html')),
  ...readdirSync(new URL('../public/app', import.meta.url)).filter((f) => f.endsWith('.html')).map((f) => `app/${f}`),
];

test('every page loads the texts first and has no texts of its own', () => {
  assert.ok(pages.length >= 10);
  for (const page of pages) {
    const html = read(`public/${page}`);
    const scripts = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
    assert.equal(scripts[0], '/i18n.js', page);
    assert.doesNotMatch(html, /navigator\.language/, `${page} picks its own language`);
    assert.doesNotMatch(html, /\ben: \{/, `${page} has its own English texts`);
  }
});

test('the Clerk sign-in and sign-up forms get German texts in German', () => {
  const clerk = read('public/clerk.js');
  assert.match(clerk, /localization: await clerkTexts\(\)/);
  assert.match(clerk, /@clerk\/localizations@\d+\.\d+\.\d+\/dist\/de-DE\.mjs/);
});
