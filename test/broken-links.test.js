/**
 * Tests for the broken-links check: dangling link:/file: dependency targets,
 * dangling node_modules symlinks, unresolvable patch rows, and the clean case.
 *
 * @module tests/broken-links
 */

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { brokenLinks } from '../lib/checks/broken-links.js';

test('broken-links: clean profile passes', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-brokenlinks-'));
  try {
    const profileRoot = join(tmp, 'profile');
    mkdirSync(join(profileRoot, 'node_modules', 'dsh-thing'), { recursive: true });
    writeFileSync(join(profileRoot, 'package.json'), JSON.stringify({ dependencies: { 'dsh-thing': '^1.0.0' } }));
    const r = brokenLinks.detect({ profileRoot });
    assert.equal(r.ok, true);
    assert.deepEqual(r.findings, []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('broken-links: dangling link: dependency target is reported', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-brokenlinks-'));
  try {
    const profileRoot = join(tmp, 'profile');
    mkdirSync(profileRoot, { recursive: true });
    writeFileSync(join(profileRoot, 'package.json'), JSON.stringify({
      dependencies: { 'dsh-refine': 'link:/nonexistent/checkout/dsh-refine' },
    }));
    const r = brokenLinks.detect({ profileRoot });
    assert.equal(r.ok, false);
    const f = r.findings.find((x) => x.kind === 'dep-path');
    assert.ok(f);
    assert.equal(f.name, 'dsh-refine');
    assert.equal(f.target, '/nonexistent/checkout/dsh-refine');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('broken-links: dangling node_modules symlink (incl. fallback chains) is reported', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-brokenlinks-'));
  try {
    const profileRoot = join(tmp, 'profile');
    mkdirSync(join(profileRoot, 'node_modules'), { recursive: true });
    // Two-hop chain ending at a missing path — existsSync resolves it all.
    const fallbackDir = join(profileRoot, '.dsh-module-fallback', 'node_modules');
    mkdirSync(fallbackDir, { recursive: true });
    symlinkSync('/nonexistent/checkout/pkg', join(fallbackDir, 'dsh-continual-harness'));
    symlinkSync(join(fallbackDir, 'dsh-continual-harness'), join(profileRoot, 'node_modules', 'dsh-continual-harness'));
    const r = brokenLinks.detect({ profileRoot });
    assert.equal(r.ok, false);
    const f = r.findings.find((x) => x.kind === 'dangling-symlink');
    assert.ok(f);
    assert.equal(f.name, 'dsh-continual-harness');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('broken-links: unresolvable patch row is reported; resolvable one is not', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-brokenlinks-'));
  try {
    const profileRoot = join(tmp, 'profile');
    mkdirSync(join(profileRoot, 'node_modules', 'dsh-present'), { recursive: true });
    writeFileSync(join(profileRoot, 'node_modules', 'dsh-present', 'package.json'), JSON.stringify({ name: 'dsh-present', version: '1.0.0' }));
    writeFileSync(join(profileRoot, 'cordis.patch.yml'), [
      '- insert:',
      '    - id: row-a',
      '      name: dsh-present',
      '    - id: row-b',
      '      name: dsh-missing',
    ].join('\n'));
    const r = brokenLinks.detect({ profileRoot });
    assert.equal(r.ok, false);
    const unresolvable = r.findings.filter((x) => x.kind === 'bundle-unresolvable').map((x) => x.name);
    assert.deepEqual(unresolvable, ['dsh-missing']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('broken-links: patch row resolvable from the global install is not reported (dsh ≥0.2 shipped rows)', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-brokenlinks-'));
  try {
    const profileRoot = join(tmp, 'profile');
    const globalRoot = join(tmp, 'global', 'dsh');
    mkdirSync(profileRoot, { recursive: true });
    mkdirSync(join(globalRoot, 'node_modules', '@deepseek-ai', 'dsh-client-locale'), { recursive: true });
    writeFileSync(
      join(globalRoot, 'node_modules', '@deepseek-ai', 'dsh-client-locale', 'package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh-client-locale', version: '0.2.0-rc.2' }),
    );
    writeFileSync(join(profileRoot, 'cordis.patch.yml'), [
      '- id: locale',
      '  name: "@deepseek-ai/dsh-client-locale"',
    ].join('\n'));
    const r = brokenLinks.detect({ profileRoot, globalRoot });
    assert.equal(r.ok, true);
    assert.deepEqual(r.findings, []);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('broken-links: model names nested inside a row config are not treated as mount rows', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'dsh-brokenlinks-'));
  try {
    const profileRoot = join(tmp, 'profile');
    mkdirSync(profileRoot, { recursive: true });
    writeFileSync(join(profileRoot, 'cordis.patch.yml'), [
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      '      vol:',
      '        models:',
      '          - id: deepseek-v4-pro',
      '            name: deepseek-v4-pro',
    ].join('\n'));
    const r = brokenLinks.detect({ profileRoot });
    const unresolvable = r.findings.filter((x) => x.kind === 'bundle-unresolvable').map((x) => x.name);
    // The row package itself is absent from both sides → one finding, and it
    // names the provider package, never the model name.
    assert.deepEqual(unresolvable, ['@deepseek-ai/dsh-llm-pi-ai']);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('broken-links: dangling links in the shared profiles layer are reported as advisory', () => {
  // A dsh reinstall leaves `profiles/node_modules` — the layer above the
  // profile — aimed at the tree that no longer exists. Nothing in the profile
  // itself is broken, so this must not fail the check; it must still be named,
  // because a profile-level resolution of those names now fails.
  const root = mkdtempSync(join(tmpdir(), 'dsh-brokenlinks-'));
  try {
    const dshHome = join(root, '.dsh');
    const profileRoot = join(dshHome, 'profiles', 'web');
    const shared = join(dshHome, 'profiles', 'node_modules');
    mkdirSync(join(profileRoot, 'node_modules', 'dsh-thing'), { recursive: true });
    writeFileSync(join(profileRoot, 'package.json'), JSON.stringify({ dependencies: { 'dsh-thing': '^1.0.0' } }));
    mkdirSync(shared, { recursive: true });
    mkdirSync(join(root, 'current-install', 'lib'), { recursive: true });
    symlinkSync(join(root, 'current-install', 'lib'), join(shared, 'yaml'));
    symlinkSync(join(root, 'vanished-install', 'lib'), join(shared, 'commander'));

    const r = brokenLinks.detect({ profileRoot, dshHome });
    assert.equal(r.ok, true);
    assert.deepEqual(r.findings, []);
    const advisory = r.detail.find((line) => line.includes('1 symlink(s)') && line.includes('commander'));
    assert.ok(advisory, `expected an advisory naming commander, got: ${JSON.stringify(r.detail)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
