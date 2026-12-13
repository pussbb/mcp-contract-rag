import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { queryWords, wordPrefixes } from '../src/db/docs.js';
import { docExcerpt, withMinRank } from '../src/server/doc-search.js';
import { crawlServiceDocs } from '../src/parser/indexer.js';
import { crawlDocs, getFolderMultiplier, detectLanguage, getChangedDocPaths } from '../src/parser/docs.js';

describe('document extraction', () => {
  it('finds documents whatever the case of their extension', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'docs-'));
    mkdirSync(path.join(root, 'sub'));
    writeFileSync(path.join(root, 'README.MD'), '# upper');
    writeFileSync(path.join(root, 'sub', 'a.md'), '# lower');
    writeFileSync(path.join(root, 'code.ts'), '');
    assert.deepEqual(await crawlDocs(root), ['README.MD', 'sub/a.md']);
  });

  it('indexes docsDirs outside the service root with paths relative to the root', async () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'docs-repo-'));
    mkdirSync(path.join(repo, 'src'));
    mkdirSync(path.join(repo, 'docs', 'deep'), { recursive: true });
    writeFileSync(path.join(repo, 'src', 'inner.md'), '# inner');
    writeFileSync(path.join(repo, 'docs', 'architecture.md'), '# arch');
    writeFileSync(path.join(repo, 'docs', 'deep', 'lazy.md'), '# lazy');
    const root = path.join(repo, 'src');
    const cfg = { name: 's', root, ignoreDirs: [], graphqlDirs: [], docsDirs: [path.join(repo, 'docs'), path.join(repo, 'missing')] };
    assert.deepEqual(await crawlServiceDocs(root, cfg), ['../docs/architecture.md', '../docs/deep/lazy.md', 'inner.md']);
    assert.deepEqual(await crawlServiceDocs(root, { ...cfg, docsDirs: [] }), ['inner.md']);
  });

  it('matches folder patterns against the stored path or the absolute path', () => {
    const folders = [{ path: '/repo/docs', multiplier: 2, enabled: true }, { path: 'guides/', multiplier: 3, enabled: true }, { path: 'off', multiplier: 9, enabled: false }];
    assert.equal(getFolderMultiplier('../docs/a.md', '/repo/docs/a.md', folders), 2);
    assert.equal(getFolderMultiplier('guides/b.md', '/repo/src/guides/b.md', folders), 3);
    assert.equal(getFolderMultiplier('off/c.md', '/repo/src/off/c.md', folders), 1);
  });

  it('reduces a query to unique lowercase words safe for a tsquery', () => {
    assert.deepEqual(queryWords("How is the app architected? App & 'x' -- C#"), ['how', 'is', 'the', 'app', 'architected']);
    assert.deepEqual(queryWords("a ! ' | :*"), []);
  });

  it('shows the model a document opening plus the matching passage, within the budget', () => {
    const content = `# Architecture\n\nHow the app is laid out.\n\n${'filler '.repeat(500)}\n\nThe router lazy loads pages.`;
    const doc = { content, snippet: 'The router <b>lazy</b> loads pages.' };
    const out = docExcerpt(doc, 400);
    assert.ok(out.startsWith('# Architecture How the app is laid out.'));
    assert.ok(out.includes('...matching passage: The router lazy loads pages.'));
    assert.ok(!out.includes('<b>') && out.length <= 400);
    const short = docExcerpt({ content: '# Tiny\n\nhello world', snippet: '<b>hello</b> world' }, 400);
    assert.equal(short, '# Tiny hello world'); // a match already inside the opening is not repeated
    assert.ok(docExcerpt(doc, 60).length <= 60);
  });

  it('drops weak hits below the minimum rank, and keeps everything when it is 0', () => {
    const hits = [{ rank: 0.4 }, { rank: 0.025 }, { rank: 0.0203 }];
    assert.deepEqual(withMinRank(hits, 0.025), [{ rank: 0.4 }, { rank: 0.025 }]);
    const mixed = [{ rank: 0, matchedAll: true }, { rank: 0.01, matchedAll: false }];
    assert.deepEqual(withMinRank(mixed, 0.025), [{ rank: 0, matchedAll: true }]); // every word matched: kept
    assert.equal(withMinRank(hits, 0), hits);
    assert.deepEqual(withMinRank(hits, 1), []);
  });

  it('adds a shortened stem prefix only for long stems, and skips stop words', () => {
    assert.deepEqual(wordPrefixes({ word: 'architecture', stem: 'architectur' }), { stemmed: 'architecture', raw: 'architect' });
    assert.deepEqual(wordPrefixes({ word: 'analysis', stem: 'analysi' }), { stemmed: 'analysis', raw: 'analy' });
    assert.deepEqual(wordPrefixes({ word: 'hosting', stem: 'host' }), { stemmed: 'hosting' });
    assert.equal(wordPrefixes({ word: 'the', stem: null }), null);
  });

  it('does not classify newly added documents as changed', () => {
    const stored = new Map([
      ['docs/old.md', { hash: 'old-hash', size: 10, mtime: 1 }],
      ['docs/changed.md', { hash: 'previous-hash', size: 10, mtime: 1 }],
    ]);
    const paths = ['docs/new.md', 'docs/changed.md', 'docs/unchanged.md'];
    const hashes = new Map([
      ['docs/new.md', 'new-hash'],
      ['docs/changed.md', 'current-hash'],
      ['docs/unchanged.md', 'unchanged-hash'],
    ]);

    assert.deepEqual(getChangedDocPaths(paths, stored, hashes), ['docs/changed.md']);
  });

  it('detects markdown language from extension', () => {
    assert.equal(detectLanguage('README.md'), 'markdown');
    assert.equal(detectLanguage('docs/index.markdown'), 'markdown');
  });

  it('detects rst language from extension', () => {
    assert.equal(detectLanguage('conf.py'), 'unknown');
    assert.equal(detectLanguage('docs/api.rst'), 'rst');
  });

  it('detects text language from extension', () => {
    assert.equal(detectLanguage('LICENSE.txt'), 'text');
  });
});
