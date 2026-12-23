import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractChangelogFromTarFiles,
  fetchGitHubTagChangelog,
  mergeVersionEntries,
  parseChangelogMarkdown,
  resolvePluginChangelogs,
  validateChangelogs,
} from '../scripts/changelog.mjs';
import { catalogHash } from '../scripts/prepare-release.mjs';
import { applyUpdates } from '../scripts/scan-versions.mjs';

test('从 CHANGELOG.md 解析 Keep-a-Changelog、Changesets 与 v 前缀标题，并忽略 Unreleased 和尾部非版本章节', () => {
  const md = [
    '# Changelog',
    '',
    '## [Unreleased]',
    '- 尚未发布的改动',
    '',
    '## [1.3.1] - 2026-12-21',
    '### Fixed',
    '- 修复超长 base64 日志正则栈溢出',
    '- 兼容 Cordis 4.0.0-rc.15',
    '',
    '## v1.3.0 (2026/12/18)',
    '* 新增连接状态变更事件',
    '',
    '## @demo/pkg@1.2.0',
    '- 初始版本',
    '',
    '## License',
    'GPL-2.0',
  ].join('\n');

  const entries = parseChangelogMarkdown(md);
  assert.deepEqual(entries, [
    {
      version: '1.3.1',
      date: '2026-12-21',
      body: '### Fixed\n- 修复超长 base64 日志正则栈溢出\n- 兼容 Cordis 4.0.0-rc.15',
    },
    {
      version: '1.3.0',
      date: '2026-12-18',
      body: '* 新增连接状态变更事件',
    },
    {
      version: '1.2.0',
      body: '- 初始版本',
    },
  ]);
});

test('优先从 npm 包内 CHANGELOG.md 提取更新日志，缺失时回退到 GitHub tag / Release', async () => {
  const filesWithChangelog = [
    { path: 'package.json', data: Buffer.from('{}') },
    { path: 'CHANGELOG.md', data: Buffer.from('## 1.1.0 - 2026-12-20\n- 来自 npm 包内 CHANGELOG\n') },
  ];
  let ghCalled = 0;
  const fromTar = await resolvePluginChangelogs(
    {
      name: '@demo/pkg',
      version: '1.1.0',
      repository: 'https://github.com/demo/pkg',
      manifest: { name: '@demo/pkg', version: '1.1.0' },
      tarChangelog: extractChangelogFromTarFiles(filesWithChangelog, { version: '1.1.0' }),
    },
    {
      existing: [{ version: '1.0.0', date: '2026-12-01', body: '- 首个版本' }],
      fetchImpl: async () => { ghCalled++; throw new Error('must not call GitHub when tarball has version'); },
    },
  );
  assert.equal(ghCalled, 0);
  assert.deepEqual(fromTar.map(e => e.version), ['1.1.0', '1.0.0']);
  assert.match(fromTar[0].body, /来自 npm 包内 CHANGELOG/);

  // Fallback to GitHub tag Release when tarball has no CHANGELOG.md
  const fromGh = await resolvePluginChangelogs(
    {
      name: '@demo/no-changelog',
      version: '2.0.0',
      repository: 'https://github.com/demo/no-changelog',
      manifest: { name: '@demo/no-changelog', version: '2.0.0' },
      tarChangelog: [],
    },
    {
      fetchImpl: async url => {
        if (url === 'https://api.github.com/repos/demo/no-changelog/releases/tags/v2.0.0') {
          return Response.json({ draft: false, published_at: '2026-12-22T10:00:00Z', body: '- 来自 GitHub Release 的更新说明' });
        }
        return new Response('{}', { status: 404 });
      },
    },
  );
  assert.deepEqual(fromGh, [{
    version: '2.0.0',
    date: '2026-12-22',
    body: '- 来自 GitHub Release 的更新说明',
  }]);

  // Fallback to tagged commit message when no GitHub Release object exists
  const fromCommit = await fetchGitHubTagChangelog('https://github.com/demo/tag-only', '0.2.0', {
    fetchImpl: async url => {
      if (url.includes('/releases/tags/') || url.includes('/contents/')) return new Response('{}', { status: 404 });
      if (url === 'https://api.github.com/repos/demo/tag-only/git/ref/tags/v0.2.0') {
        return Response.json({ object: { type: 'commit', sha: 'abc123' } });
      }
      if (url === 'https://api.github.com/repos/demo/tag-only/git/commits/abc123') {
        return Response.json({ message: 'feat: 支持自动刷新订阅列表', committer: { date: '2026-12-19T08:00:00Z' } });
      }
      return new Response('{}', { status: 404 });
    },
  });
  assert.deepEqual(fromCommit, [{ version: '0.2.0', date: '2026-12-19', body: 'feat: 支持自动刷新订阅列表' }]);
});

test('目录哈希感知 changelogs 变更，下架插件时自动清理其 changelogs', () => {
  const plugins = [
    { name: '@demo/a', version: '1.0.0', title: 'A', description: 'A', author: { name: 'x' }, repository: 'https://github.com/demo/a' },
    { name: '@demo/b', version: '1.0.0', title: 'B', description: 'B', author: { name: 'x' }, repository: 'https://github.com/demo/b' },
  ];
  const cl1 = { '@demo/a': [{ version: '1.0.0', date: '2026-12-20', body: '- init' }] };
  const cl2 = { '@demo/a': [{ version: '1.0.0', date: '2026-12-20', body: '- updated note' }] };
  validateChangelogs(cl1, plugins);
  assert.notEqual(catalogHash(plugins, cl1), catalogHash(plugins, cl2));
  assert.equal(catalogHash(plugins), catalogHash(plugins, {}));

  const next = applyUpdates(
    { plugins },
    [
      { name: '@demo/a', previous: '1.0.0', previousPlugin: plugins[0], remove: true },
      {
        previous: '1.0.0',
        previousPlugin: plugins[1],
        plugin: { ...plugins[1], version: '1.1.0' },
        changelog: mergeVersionEntries([], [{ version: '1.1.0', date: '2026-12-23', body: '- B 1.1.0' }]),
      },
    ],
    {
      '@demo/a': [{ version: '1.0.0', body: '- old A' }],
      '@demo/b': [{ version: '1.0.0', body: '- old B' }],
    },
  );
  assert.equal(next.changed, true);
  assert.deepEqual(next.plugins.map(p => `${p.name}@${p.version}`), ['@demo/b@1.1.0']);
  assert.deepEqual(next.changelogs, {
    '@demo/b': [
      { version: '1.1.0', date: '2026-12-23', body: '- B 1.1.0' },
      { version: '1.0.0', body: '- old B' },
    ],
  });
});

test('GitHub 回退按多版本 SemVer 补齐历史与跨版本更新日志（排除高于审批版本与已收录版本）', async () => {
  const resolved = await resolvePluginChangelogs(
    {
      name: '@demo/multi',
      version: '1.3.0',
      repository: 'https://github.com/demo/multi',
      tarChangelog: [],
    },
    {
      existing: [{ version: '1.0.0', date: '2026-12-01', body: '- v1.0.0 init' }],
      fetchImpl: async url => {
        if (url === 'https://api.github.com/repos/demo/multi/tags?per_page=30') {
          return Response.json([
            { name: 'v1.4.0' },
            { name: 'v1.3.0' },
            { name: 'v1.2.0' },
            { name: 'v1.0.0' },
          ]);
        }
        if (url === 'https://api.github.com/repos/demo/multi/releases/tags/v1.3.0') {
          return Response.json({ draft: false, published_at: '2026-12-20T00:00:00Z', body: '### 新增\n- 支持 **Markdown** 渲染' });
        }
        if (url === 'https://api.github.com/repos/demo/multi/releases/tags/v1.2.0') {
          return Response.json({ draft: false, published_at: '2026-12-10T00:00:00Z', body: '- 修复多版本升级提示' });
        }
        return new Response('{}', { status: 404 });
      },
    },
  );
  assert.deepEqual(resolved, [
    { version: '1.3.0', date: '2026-12-20', body: '### 新增\n- 支持 **Markdown** 渲染' },
    { version: '1.2.0', date: '2026-12-10', body: '- 修复多版本升级提示' },
    { version: '1.0.0', date: '2026-12-01', body: '- v1.0.0 init' },
  ]);
});
