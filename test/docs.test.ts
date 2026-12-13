import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { queryWords } from '../src/db/docs.js';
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
    const cfg = { name: 's', root, ignoreDirs: [], docsDirs: [path.join(repo, 'docs'), path.join(repo, 'missing')] };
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
