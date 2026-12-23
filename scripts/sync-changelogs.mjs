import { pathToFileURL } from 'node:url';
import { fetchJson, fetchPackage, readCatalog } from './catalog.mjs';
import { mergeVersionEntries, readChangelogs, resolvePluginChangelogs, writeChangelogs } from './changelog.mjs';
import { downloadTarFiles } from './review.mjs';

const resolveMerged = (existing, resolved) => mergeVersionEntries(existing, resolved);

const CNB_REGISTRY = 'https://npm.cnb.cool/luckylillia/i/-/packages';

async function fetchManifestForSync(plugin, { fetchImpl = globalThis.fetch } = {}) {
  try {
    const pkg = await fetchPackage(plugin.name, { version: plugin.version, fetchImpl });
    return pkg.metadata;
  } catch {
    if (!plugin.github) return null;
    try {
      const packument = await fetchJson(`${CNB_REGISTRY}/${encodeURIComponent(plugin.name)}`, { fetchImpl });
      return packument?.versions?.[plugin.version] ?? null;
    } catch {
      return null;
    }
  }
}

export async function syncChangelogs({
  root = process.cwd(),
  fetchImpl = globalThis.fetch,
  token = process.env.GITHUB_TOKEN,
  backfill = false,
  log = console.log,
} = {}) {
  const { plugins } = await readCatalog(root);
  const current = await readChangelogs(root);
  const next = {};

  for (const plugin of plugins) {
    const existing = current[plugin.name] ?? [];
    if (!backfill && existing.some(entry => entry.version === plugin.version)) {
      next[plugin.name] = existing;
      continue;
    }
    const manifest = await fetchManifestForSync(plugin, { fetchImpl });
    const resolved = await resolvePluginChangelogs(
      {
        name: plugin.name,
        version: plugin.version,
        repository: plugin.repository,
        manifest,
      },
      { existing: backfill ? [] : existing, loadTarFiles: downloadTarFiles, fetchImpl, token },
    );
    const merged = backfill ? resolveMerged(existing, resolved) : resolved;
    if (merged.length) {
      next[plugin.name] = merged;
      log(`[sync-changelogs] ${plugin.name}@${plugin.version}: ${merged.length} version(s)`);
    } else {
      log(`[sync-changelogs] ${plugin.name}@${plugin.version}: (none)`);
    }
  }

  return writeChangelogs(root, next, plugins);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  syncChangelogs({ backfill: process.argv.includes('--backfill') }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
