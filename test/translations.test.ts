import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { findTranslationUsages, flattenTranslations, isTranslationFile, localeOf, parseLocaleFile, parsePo, parseResx } from '../src/parser/translations.js';
import { isRelevantChange } from '../src/parser/watch.js';
import { nudgeTerm } from '../src/hooks/handlers.js';

describe('locale files', () => {
  it('recognizes locale JSON files by folder and derives locale and namespace', () => {
    assert.ok(isTranslationFile('src/locales/langs/en.json'));
    assert.ok(isTranslationFile('public/locales/de/common.json'));
    assert.ok(!isTranslationFile('package.json'));
    assert.ok(!isTranslationFile('src/locales/readme.md'));
    assert.deepEqual(localeOf('src/locales/langs/en.json'), { locale: 'en', namespace: '' });
    assert.deepEqual(localeOf('public/locales/pt-BR/common.json'), { locale: 'pt-BR', namespace: 'common' });
    assert.deepEqual(localeOf('i18n/messages.json'), { locale: 'messages', namespace: '' });
  });

  it('flattens nested JSON to dotted keys and skips empty files', () => {
    assert.deepEqual(flattenTranslations({ a: { b: 'x', c: ['y', 'z'] }, n: 3 }), [
      { key: 'a.b', value: 'x' }, { key: 'a.c.0', value: 'y' }, { key: 'a.c.1', value: 'z' }, { key: 'n', value: '3' },
    ]);
    assert.equal(parseLocaleFile('locales/en.json', '{"a": null}'), null);
    assert.equal(parseLocaleFile('locales/en.json', 'not json'), null);
    assert.equal(parseLocaleFile('locales/en.json', '{"hi": "Hello {{name}}"}')?.entries[0]?.value, 'Hello {{name}}');
  });

  it('the watcher reacts to locale files but not to other JSON', () => {
    assert.ok(isRelevantChange('src/locales/en.json', []));
    assert.ok(!isRelevantChange('package.json', []));
  });
});

describe('translation key usages', () => {
  it('finds t(), i18n.t(), $t() and i18nKey with their lines', () => {
    const src = [
      "const a = t('home.title');",
      'const b = i18n.t("home.sub", { n: 1 });',
      '<Trans i18nKey="home.trans" />',
      '<Trans i18nKey={\'home.braced\'} />',
      'const c = $t(`home.tpl`);',
    ].join('\n');
    assert.deepEqual(findTranslationUsages(src), [
      { key: 'home.title', line: 1, dynamic: false },
      { key: 'home.sub', line: 2, dynamic: false },
      { key: 'home.trans', line: 3, dynamic: false },
      { key: 'home.braced', line: 4, dynamic: false },
      { key: 'home.tpl', line: 5, dynamic: false },
    ]);
  });

  it('keeps the fixed prefix of a template literal as a dynamic usage', () => {
    assert.deepEqual(findTranslationUsages('t(`status.${s}.label`)'), [{ key: 'status.', line: 1, dynamic: true }]);
    assert.deepEqual(findTranslationUsages('t(`${prefix}.x`)'), []);
  });

  it('finds both keys of a conditional argument', () => {
    const src = "{t(backup ? 'impersonation.exit' : 'impersonation.signOut')}\nconst x = t(fmt(a, 'no.key'), 1);\n";
    assert.deepEqual(findTranslationUsages(src), [
      { key: 'impersonation.exit', line: 1, dynamic: false },
      { key: 'impersonation.signOut', line: 1, dynamic: false },
    ]);
  });

  it('ignores names that merely end in t and calls without a string key', () => {
    assert.deepEqual(findTranslationUsages("set('a.b'); format('x.y'); t(key); t(); split('a')"), []);
  });
});

describe('grep nudge for translation keys', () => {
  it('treats a dotted pattern as a possible translation key', () => {
    assert.deepEqual(nudgeTerm('Grep', { pattern: 'impersonation\\.banner' }), { kind: 'text', term: 'impersonation.banner' });
    assert.deepEqual(nudgeTerm('Grep', { pattern: 'useAuth' }), { kind: 'symbol', term: 'useAuth' });
    assert.deepEqual(nudgeTerm('Grep', { pattern: '/v3/admin/customers' }), { kind: 'route', term: '/v3/admin/customers' });
    assert.equal(nudgeTerm('Grep', { pattern: 'foo.*bar' }), null);
  });
});

describe('other languages', () => {
  it('finds Python gettext calls', () => {
    const src = 'a = _("Save changes")\nb = gettext(\'home.title\')\nc = foo_("no")\nd = ngettext("one", "many", n)\n';
    assert.deepEqual(findTranslationUsages(src, 'python'), [
      { key: 'Save changes', line: 1, dynamic: false },
      { key: 'home.title', line: 2, dynamic: false },
      { key: 'one', line: 4, dynamic: false },
    ]);
  });

  it('finds C# localizer indexers and GetString calls', () => {
    const src = 'var a = _localizer["Home.Title"];\nvar b = Localizer[@"Save"];\nvar c = res.GetString("Err.Fail");\nvar d = Other["x"];\n';
    assert.deepEqual(findTranslationUsages(src, 'csharp').map((u) => [u.key, u.line]), [['Home.Title', 1], ['Save', 2], ['Err.Fail', 3]]);
  });

  it('parses gettext .po files, with context, plurals and continuation lines', () => {
    const po = 'msgid ""\nmsgstr "Language: de\\n"\n\nmsgid "Save"\nmsgstr "Speichern"\n\nmsgctxt "menu"\nmsgid "Open"\nmsgstr ""\n\nmsgid "Long "\n"text"\nmsgstr "Langer "\n"Text"\n';
    assert.deepEqual(parsePo(po), [
      { key: 'Save', value: 'Speichern' }, { key: 'menu|Open', value: 'Open' }, { key: 'Long text', value: 'Langer Text' },
    ]);
    assert.deepEqual(localeOf('locale/de/LC_MESSAGES/django.po'), { locale: 'de', namespace: 'django' });
    assert.ok(isTranslationFile('locale/de/LC_MESSAGES/django.po'));
  });

  it('parses .resx files and derives locale from the file name', () => {
    const xml = '<root><data name="Home.Title" xml:space="preserve"><value>Fish &amp; Chips</value></data><data name="Logo" type="System.Resources.ResXFileRef"><value>a.png</value></data></root>';
    assert.deepEqual(parseResx(xml), [{ key: 'Home.Title', value: 'Fish & Chips' }]);
    assert.deepEqual(localeOf('Resources/Strings.de.resx'), { locale: 'de', namespace: 'Strings' });
    assert.deepEqual(localeOf('Resources/Strings.resx'), { locale: 'default', namespace: 'Strings' });
  });
});
