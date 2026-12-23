import { readFile, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { fetchJson, isPackageName, isVersion, MarketError, normalizeRepository } from './catalog.mjs';

export const MAX_CHANGELOG_ENTRIES = 10;
export const MAX_CHANGELOG_BODY = 8000;

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const HEADING_PATTERN = /^(#{1,3})\s+(.+?)\s*$/gm;
const CHANGELOG_FILE_PATTERN = /^(?:changelog|changes|history)(?:\.(?:md|markdown|txt))?$/i;
const utf8 = new TextDecoder('utf-8', { fatal: false });

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function sanitizeBody(raw) {
  if (typeof raw !== 'string') return '';
  let cleaned = raw
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length > MAX_CHANGELOG_BODY) {
    cleaned = `${cleaned.slice(0, MAX_CHANGELOG_BODY - 1).trimEnd()}…`;
  }
  return cleaned;
}

function normalizeDate(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  const iso = /^(\d{4})[./-](\d{1,2})[./-](\d{1,2})/.exec(trimmed);
  if (!iso) return undefined;
  const month = Number(iso[2]);
  const day = Number(iso[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  return `${iso[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function compareSemver(a, b) {
  const parse = v => {
    const [core, rest = ''] = String(v).split('-', 2);
    const pre = rest.split('+', 1)[0];
    const nums = core.split('.').map(Number);
    return { nums, pre: pre ? pre.split('.') : [] };
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    if (pa.pre[i] === undefined) return -1;
    if (pb.pre[i] === undefined) return 1;
    if (pa.pre[i] === pb.pre[i]) continue;
    const na = /^\d+$/.test(pa.pre[i]) ? Number(pa.pre[i]) : null;
    const nb = /^\d+$/.test(pb.pre[i]) ? Number(pb.pre[i]) : null;
    if (na !== null && nb !== null) return na - nb;
    if (na !== null) return -1;
    if (nb !== null) return 1;
    return pa.pre[i] < pb.pre[i] ? -1 : 1;
  }
  return 0;
}

function parseVersionHeading(headingText) {
  // Strip surrounding markdown links like `[1.2.3](https://...)` -> `1.2.3`
  const plain = headingText.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1').trim();
  if (/^\[?unreleased\]?$/i.test(plain) || /^未发布/.test(plain)) return null;
  // Supports: `1.2.3`, `v1.2.3`, `[1.2.3] - 2026-12-21`, `@scope/pkg@1.2.3 (2026-12-21)`
  const match = /^(?:@[a-z0-9._-]+\/[a-z0-9._-]+@|[a-z0-9._-]+@)?\[?[vV]?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\]?(?:\s*[-–—(（]?\s*(\d{4}[./-]\d{1,2}[./-]\d{1,2})\s*[)）]?)?/i.exec(plain);
  if (!match) return null;
  const version = match[1];
  if (!isVersion(version)) return null;
  const date = match[2] ? normalizeDate(match[2]) : undefined;
  return { version, ...(date ? { date } : {}) };
}

/**
 * Parse Keep-a-Changelog / Changesets / Conventional-Changelog style Markdown into
 * `[{ version, date?, body }]` entries.
 */
export function parseChangelogMarkdown(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) return [];
  const source = markdown.replace(/\r\n?/g, '\n');
  const matches = [];
  for (const match of source.matchAll(HEADING_PATTERN)) {
    const parsed = parseVersionHeading(match[2]);
    if (!parsed) continue;
    matches.push({
      level: match[1].length,
      start: match.index,
      bodyStart: match.index + match[0].length,
      ...parsed,
    });
  }
  if (!matches.length) return [];

  // Use the shallowest heading level that actually carries version numbers (typically ##, or #).
  const targetLevel = Math.min(...matches.map(item => item.level));
  const versionHeadings = matches.filter(item => item.level === targetLevel);

  // Also locate any non-version heading of <= targetLevel so trailing sections (e.g. `## License`) don't bleed in.
  const allTopHeadings = [...source.matchAll(HEADING_PATTERN)]
    .filter(m => m[1].length <= targetLevel)
    .map(m => m.index);

  const entries = [];
  const seen = new Set();
  for (const current of versionHeadings) {
    if (seen.has(current.version)) continue;
    const nextBoundary = allTopHeadings.find(idx => idx > current.start) ?? source.length;
    const body = sanitizeBody(source.slice(current.bodyStart, nextBoundary));
    if (!body) continue;
    seen.add(current.version);
    entries.push({
      version: current.version,
      ...(current.date ? { date: current.date } : {}),
      body,
    });
  }
  return entries;
}

function safeChangelogPath(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 512) return null;
  const normalized = value.trim().replace(/^\.\//, '');
  if (normalized.startsWith('/') || /[:\\\x00-\x1f\x7f]/.test(normalized)) return null;
  if (normalized.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return normalized;
}

export function extractChangelogFromTarFiles(files, manifest) {
  if (!Array.isArray(files) || !files.length) return [];
  const declared = safeChangelogPath(manifest?.llbot?.changelog);
  let target = declared ? files.find(file => file.path.toLowerCase() === declared.toLowerCase()) : undefined;
  if (!target) {
    target = files.find(file => !file.path.includes('/') && CHANGELOG_FILE_PATTERN.test(posix.basename(file.path)));
  }
  if (!target || !target.data?.length || target.data.length > 2 * 1024 * 1024) return [];
  const content = utf8.decode(target.data);
  const parsed = parseChangelogMarkdown(content);
  if (!manifest?.version || !isVersion(manifest.version)) return parsed.slice(0, MAX_CHANGELOG_ENTRIES);
  return parsed
    .filter(entry => compareSemver(entry.version, manifest.version) <= 0)
    .slice(0, MAX_CHANGELOG_ENTRIES);
}

const COMPARE_ONLY_BODY = /^\s*\*?\*?Full Changelog\*?\*?:\s*https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/compare\/([^\s]+?)\.\.\.([^\s]+)\s*$/i;
const BOILERPLATE_COMMIT = /^(?:v?\d+\.\d+\.\d+|(?:chore|ci|test|build)(?:\([^)]*\))?:|(?:release)(?:\([^)]*\))?:\s*(?:bump|release)?)/i;

/**
 * Fallback when the package archive has no CHANGELOG.md entry for `version`:
 * 1. GitHub Release body at tag `v<version>` or `<version>` (unless it is only an empty auto-compare link)
 * 2. CHANGELOG.md committed in the GitHub repo at tag `v<version>` or `<version>`
 * 3. Commit list from GitHub compare (`<prevTag>...<tag>`), or annotated tag / tagged commit message for initial tags
 */
export async function fetchGitHubTagChangelog(repository, version, { previousVersion, previousTag, fetchImpl = globalThis.fetch, token } = {}) {
  if (!repository || !isVersion(version)) return [];
  let canonical;
  try { canonical = normalizeRepository(repository); } catch { return []; }
  const [owner, repo] = canonical.slice('https://github.com/'.length).split('/');
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const getOptional = async path => {
    try {
      return await fetchJson(`https://api.github.com/repos/${owner}/${repo}${path}`, { fetchImpl, headers, maxBytes: 2 * 1024 * 1024, timeoutMs: 15_000 });
    } catch {
      return null;
    }
  };

  const candidateTags = [`v${version}`, version];
  let compareHint = null;
  let releaseDate;

  // 1. GitHub Release notes
  for (const tag of candidateTags) {
    const release = await getOptional(`/releases/tags/${encodeURIComponent(tag)}`);
    if (release && !release.draft && typeof release.body === 'string') {
      releaseDate = normalizeDate(release.published_at || release.created_at);
      const body = sanitizeBody(release.body);
      const compareOnly = COMPARE_ONLY_BODY.exec(body);
      if (compareOnly) {
        compareHint = { base: compareOnly[1], head: compareOnly[2] };
        break;
      }
      if (body) {
        return [{ version, ...(releaseDate ? { date: releaseDate } : {}), body }];
      }
    }
  }

  // 2. Repo root CHANGELOG.md on the tag (in case author omitted CHANGELOG.md from npm `files`)
  for (const tag of candidateTags) {
    for (const filename of ['CHANGELOG.md', 'changelog.md']) {
      const file = await getOptional(`/contents/${filename}?ref=${encodeURIComponent(tag)}`);
      if (file?.type === 'file' && file.encoding === 'base64' && typeof file.content === 'string') {
        const parsed = parseChangelogMarkdown(Buffer.from(file.content, 'base64').toString('utf8'))
          .filter(entry => compareSemver(entry.version, version) <= 0);
        if (parsed.some(entry => entry.version === version)) {
          return parsed.slice(0, MAX_CHANGELOG_ENTRIES);
        }
      }
    }
  }

  // 3. Compare range against previous tag when available
  let headTag = compareHint?.head;
  let baseTag = compareHint?.base ?? previousTag ?? (previousVersion ? `v${previousVersion}` : undefined);
  if (!headTag) {
    for (const tag of candidateTags) {
      const ref = await getOptional(`/git/ref/tags/${encodeURIComponent(tag)}`);
      if (ref?.object?.sha) {
        headTag = tag;
        break;
      }
    }
  }
  if (headTag && !baseTag) {
    const tags = await getOptional('/tags?per_page=30');
    if (Array.isArray(tags)) {
      const idx = tags.findIndex(item => item?.name === headTag);
      if (idx >= 0 && tags[idx + 1]?.name) baseTag = tags[idx + 1].name;
    }
  }
  if (headTag && baseTag && headTag !== baseTag) {
    const comp = await getOptional(`/compare/${encodeURIComponent(baseTag)}...${encodeURIComponent(headTag)}`);
    if (Array.isArray(comp?.commits) && comp.commits.length > 0) {
      const subjects = comp.commits
        .map(item => String(item?.commit?.message ?? '').split(/\r?\n/, 1)[0].trim())
        .filter(line => line && !/^Merge\s+(?:pull request|branch)\b/i.test(line));
      const meaningful = subjects.filter(line => !BOILERPLATE_COMMIT.test(line));
      const picked = [...new Set(meaningful.length ? meaningful : subjects)].slice(0, 12);
      if (picked.length) {
        const lastCommit = comp.commits.at(-1)?.commit;
        const date = releaseDate ?? normalizeDate(lastCommit?.committer?.date || lastCommit?.author?.date);
        const body = sanitizeBody(picked.map(line => `- ${line}`).join('\n'));
        if (body) return [{ version, ...(date ? { date } : {}), body }];
      }
    }
  }

  // 4. Git tag annotation or single tagged commit message (initial release fallback)
  for (const tag of headTag ? [headTag] : candidateTags) {
    const ref = await getOptional(`/git/ref/tags/${encodeURIComponent(tag)}`);
    const obj = ref?.object;
    if (!obj?.sha || !obj?.type) continue;
    if (obj.type === 'tag') {
      const tagObj = await getOptional(`/git/tags/${obj.sha}`);
      const body = sanitizeBody(tagObj?.message);
      if (body) {
        const date = releaseDate ?? normalizeDate(tagObj?.tagger?.date);
        return [{ version, ...(date ? { date } : {}), body }];
      }
    } else if (obj.type === 'commit') {
      const commitObj = await getOptional(`/git/commits/${obj.sha}`);
      const rawMsg = typeof commitObj?.message === 'string' ? commitObj.message.trim() : '';
      if (rawMsg && !/^(?:v?\d+\.\d+\.\d+|(?:chore|release)(?:\([^)]*\))?:\s*(?:bump|release)?[^\n]*\d+\.\d+\.\d+)\s*$/i.test(rawMsg)) {
        const body = sanitizeBody(rawMsg);
        if (body) {
          const date = releaseDate ?? normalizeDate(commitObj?.committer?.date || commitObj?.author?.date);
          return [{ version, ...(date ? { date } : {}), body }];
        }
      }
    }
  }

  return [];
}

export function mergeVersionEntries(existing = [], incoming = []) {
  const byVersion = new Map();
  for (const item of existing) {
    if (item && isVersion(item.version) && sanitizeBody(item.body)) {
      byVersion.set(item.version, {
        version: item.version,
        ...(item.date && DATE_PATTERN.test(item.date) ? { date: item.date } : {}),
        body: sanitizeBody(item.body),
      });
    }
  }
  for (const item of incoming) {
    if (item && isVersion(item.version) && sanitizeBody(item.body)) {
      const prev = byVersion.get(item.version);
      const date = (item.date && DATE_PATTERN.test(item.date) ? item.date : undefined) ?? prev?.date;
      byVersion.set(item.version, {
        version: item.version,
        ...(date ? { date } : {}),
        body: sanitizeBody(item.body),
      });
    }
  }
  return [...byVersion.values()]
    .sort((a, b) => compareSemver(b.version, a.version))
    .slice(0, MAX_CHANGELOG_ENTRIES);
}

function parseTagSemver(tagName) {
  if (typeof tagName !== 'string') return null;
  const cleaned = tagName.trim().replace(/^[vV]/, '');
  return isVersion(cleaned) ? cleaned : null;
}

async function listGitHubSemverTags(repository, { fetchImpl = globalThis.fetch, token } = {}) {
  if (!repository) return [];
  let canonical;
  try { canonical = normalizeRepository(repository); } catch { return []; }
  const [owner, repo] = canonical.slice('https://github.com/'.length).split('/');
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  try {
    const raw = await fetchJson(`https://api.github.com/repos/${owner}/${repo}/tags?per_page=30`, {
      fetchImpl,
      headers,
      maxBytes: 2 * 1024 * 1024,
      timeoutMs: 15_000,
    });
    if (!Array.isArray(raw)) return [];
    const byVersion = new Map();
    for (const item of raw) {
      const ver = parseTagSemver(item?.name);
      if (ver && !byVersion.has(ver)) {
        byVersion.set(ver, { version: ver, tag: item.name });
      }
    }
    return [...byVersion.values()].sort((a, b) => compareSemver(b.version, a.version));
  } catch {
    return [];
  }
}

/**
 * Resolve changelog entries for a plugin release:
 * 1. Prefer `CHANGELOG.md` extracted from the npm tarball (`tarChangelog` or `loadTarFiles`)
 * 2. Fall back to GitHub tags/Releases (`<= version`, collecting intermediate versions missed since `existing`)
 */
export async function resolvePluginChangelogs(
  { version, previousVersion, repository, manifest, tarChangelog },
  { existing = [], loadTarFiles, fetchImpl = globalThis.fetch, token } = {},
) {
  let fromTar = Array.isArray(tarChangelog) ? tarChangelog : [];
  if (!fromTar.length && loadTarFiles && manifest) {
    try {
      const files = await loadTarFiles(manifest, { fetchImpl });
      fromTar = extractChangelogFromTarFiles(files, manifest);
    } catch {
      fromTar = [];
    }
  }

  if (fromTar.some(entry => entry.version === version)) {
    return mergeVersionEntries(existing, fromTar);
  }

  const existingSorted = mergeVersionEntries([], existing);
  const highestExisting = existingSorted[0]?.version;
  const allTags = await listGitHubSemverTags(repository, { fetchImpl, token });
  const eligible = allTags.filter(item => compareSemver(item.version, version) <= 0);
  const targets = eligible
    .filter(item => !highestExisting || compareSemver(item.version, highestExisting) > 0)
    .slice(0, MAX_CHANGELOG_ENTRIES);

  const fromGitHub = [];
  if (targets.length > 0) {
    for (const target of targets) {
      const idx = eligible.findIndex(item => item.version === target.version);
      const prevTag = idx >= 0 ? eligible[idx + 1]?.tag : undefined;
      const entries = await fetchGitHubTagChangelog(repository, target.version, {
        previousTag: prevTag,
        previousVersion: idx >= 0 ? eligible[idx + 1]?.version : previousVersion,
        fetchImpl,
        token,
      });
      fromGitHub.push(...entries);
      // If repo root CHANGELOG.md returned multiple historical versions already, stop early
      if (entries.length > 1) break;
    }
  } else {
    fromGitHub.push(...await fetchGitHubTagChangelog(repository, version, { previousVersion, fetchImpl, token }));
  }

  return mergeVersionEntries(existing, [...fromTar, ...fromGitHub]);
}

export function validateChangelogs(changelogs, plugins) {
  if (!object(changelogs)) {
    throw new MarketError('changelogs.json 必须是按包名索引的对象。', { code: 'INVALID_CHANGELOGS' });
  }
  const allowedNames = Array.isArray(plugins) ? new Set(plugins.map(plugin => plugin.name)) : null;
  for (const [name, entries] of Object.entries(changelogs)) {
    if (!isPackageName(name)) {
      throw new MarketError(`changelogs.json 包含无效包名：${name}。`, { code: 'INVALID_CHANGELOGS' });
    }
    if (allowedNames && !allowedNames.has(name)) {
      throw new MarketError(`changelogs.json 包含未在 plugins.json 登记的插件：${name}。`, { code: 'INVALID_CHANGELOGS' });
    }
    if (!Array.isArray(entries) || entries.length === 0 || entries.length > MAX_CHANGELOG_ENTRIES) {
      throw new MarketError(`插件 ${name} 的更新日志必须是 1..${MAX_CHANGELOG_ENTRIES} 条的数组。`, { code: 'INVALID_CHANGELOGS' });
    }
    const seenVersions = new Set();
    for (const item of entries) {
      if (!object(item) || !Object.keys(item).every(k => ['version', 'date', 'body'].includes(k))) {
        throw new MarketError(`插件 ${name} 的更新日志条目包含无效字段。`, { code: 'INVALID_CHANGELOGS' });
      }
      if (!isVersion(item.version) || seenVersions.has(item.version)) {
        throw new MarketError(`插件 ${name} 的更新日志包含无效或重复版本号：${item.version}。`, { code: 'INVALID_CHANGELOGS' });
      }
      seenVersions.add(item.version);
      if (Object.hasOwn(item, 'date') && (typeof item.date !== 'string' || !DATE_PATTERN.test(item.date))) {
        throw new MarketError(`插件 ${name} 的更新日志日期格式必须是 YYYY-MM-DD。`, { code: 'INVALID_CHANGELOGS' });
      }
      if (typeof item.body !== 'string' || !item.body.trim() || item.body !== item.body.trim()
        || item.body.length > MAX_CHANGELOG_BODY || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(item.body)) {
        throw new MarketError(`插件 ${name} 的更新日志正文无效或超过长度限制。`, { code: 'INVALID_CHANGELOGS' });
      }
    }
  }
}

export function sortChangelogs(changelogs, plugins) {
  const allowed = Array.isArray(plugins) ? new Set(plugins.map(plugin => plugin.name)) : null;
  const sorted = {};
  for (const name of Object.keys(changelogs ?? {}).sort((a, b) => a.localeCompare(b, 'en'))) {
    if (allowed && !allowed.has(name)) continue;
    const entries = mergeVersionEntries([], changelogs[name]);
    if (entries.length) sorted[name] = entries;
  }
  return sorted;
}

export async function readChangelogs(root = process.cwd(), plugins) {
  let raw;
  try {
    raw = await readFile(join(root, 'changelogs.json'), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw new MarketError('无法读取 changelogs.json。', { code: 'INVALID_CHANGELOGS', cause: error });
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new MarketError('changelogs.json 不是有效的 JSON。', { code: 'INVALID_CHANGELOGS', cause: error });
  }
  validateChangelogs(parsed, plugins);
  return parsed;
}

export async function writeChangelogs(root, changelogs, plugins) {
  const normalized = sortChangelogs(changelogs, plugins);
  validateChangelogs(normalized, plugins);
  await writeFile(join(root, 'changelogs.json'), `${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
  return normalized;
}
