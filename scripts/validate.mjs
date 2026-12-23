import { matchesPublishedPlugin, readCatalog, resolvePlugin } from './catalog.mjs';
import { readChangelogs } from './changelog.mjs';

try {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--remote')) throw new Error('用法：node scripts/validate.mjs [--remote]');
  const { plugins } = await readCatalog();
  const changelogs = await readChangelogs(process.cwd(), plugins);
  if (args.includes('--remote')) {
    for (const plugin of plugins) {
      const current = await resolvePlugin(plugin.name, { version: plugin.version, githubToken: process.env.GITHUB_TOKEN });
      if (!matchesPublishedPlugin(plugin, current.plugin)) {
        throw new Error(`${plugin.name} 的目录元数据与已登记 npm 版本不一致，请从发布包重新同步。`);
      }
    }
  }
  console.log(`已校验 ${plugins.length} 个插件及对应版本（含 ${Object.keys(changelogs).length} 个插件更新日志）${args.includes('--remote') ? '（含 npm 和 GitHub 元数据）' : ''}。`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
