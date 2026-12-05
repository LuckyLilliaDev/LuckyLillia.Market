import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import {
  MAX_ARCHIVE_BYTES,
  MAX_DOWNLOAD_BYTES,
  MAX_FILE_BYTES,
  MAX_FILES,
  reviewPackage,
} from '../scripts/review.mjs';

const env = {
  MARKET_AI_BASE_URL: 'https://ai.example.com/api',
  MARKET_AI_MODEL: 'test-review',
  MARKET_AI_API_KEY: 'sk-test-limits',
};
const packageJson = { name: 'luckylillia-plugin-limits-test', version: '1.0.0', main: 'index.js' };
const approvedEnvelope = {
  id: 'completion-limits',
  model: 'test-review',
  choices: [{
    finish_reason: 'stop',
    message: { content: JSON.stringify({ decision: 'approve', summary: '静态审查通过', findings: [] }) },
  }],
};

function buildTar(entries) {
  const chunks = [];
  for (const [path, raw] of Object.entries(entries)) {
    const data = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    const header = Buffer.alloc(512);
    header.write(`package/${path}`, 0, 100);
    for (const [offset, width, value] of [[100, 8, 0o644], [108, 8, 0], [116, 8, 0], [124, 12, data.length], [136, 12, 0]]) {
      header.write(value.toString(8).padStart(width - 1, '0'), offset, width - 1);
    }
    header.fill(32, 148, 156);
    header[156] = 48;
    header.write('ustar', 257);
    header.write('00', 263);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(checksum.toString(8).padStart(6, '0'), 148, 6);
    header[154] = 0;
    chunks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return Buffer.concat([...chunks, Buffer.alloc(1024)]);
}

function manifestFor(bytes) {
  return {
    ...packageJson,
    dist: {
      tarball: 'https://registry.npmjs.org/luckylillia-plugin-limits-test/-/luckylillia-plugin-limits-test-1.0.0.tgz',
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
    },
  };
}

test('包大小和数量限制符合预期配置', () => {
  assert.equal(MAX_DOWNLOAD_BYTES, 50 * 1024 * 1024);
  assert.equal(MAX_ARCHIVE_BYTES, 128 * 1024 * 1024);
  assert.equal(MAX_FILE_BYTES, 8 * 1024 * 1024);
  assert.equal(MAX_FILES, 3000);
});

test('允许 16 MiB 到 50 MiB 之间含大量图片资源的压缩包通过审查', async () => {
  const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex');
  const makePng = size => Buffer.concat([pngHeader, randomBytes(size - pngHeader.length)]);
  const tar = buildTar({
    'package.json': JSON.stringify(packageJson),
    'index.js': 'export const ok = true;\n',
    'assets/a.png': makePng(6 * 1024 * 1024),
    'assets/b.png': makePng(6 * 1024 * 1024),
    'assets/c.png': makePng(6 * 1024 * 1024),
  });
  const compressed = gzipSync(tar, { level: 1 });
  assert.ok(compressed.length > 16 * 1024 * 1024 && compressed.length <= MAX_DOWNLOAD_BYTES, `compressed=${compressed.length}`);
  const manifest = manifestFor(compressed);
  let aiCalls = 0;
  const result = await reviewPackage(manifest, {
    env,
    logger: () => {},
    fetchImpl: async url => {
      if (url === manifest.dist.tarball) {
        return new Response(compressed, { headers: { 'content-length': String(compressed.length) } });
      }
      aiCalls++;
      return new Response(JSON.stringify(approvedEnvelope), { headers: { 'content-type': 'application/json' } });
    },
  });
  assert.equal(result.approved, true);
  assert.equal(result.status, 'approved');
  assert.equal(aiCalls, 1);
  assert.equal(result.coverage.compressedBytes, compressed.length);
  assert.equal(result.coverage.omittedFiles.length, 3);
  assert.deepEqual(result.coverage.inspectedFiles, ['package.json', 'index.js']);
});

test('超过 50 MiB 下载上限时在 Content-Length 与流式读取路径都明确提示上限和大小', async () => {
  const manifest = manifestFor(Buffer.from('placeholder'));

  // 1) Content-Length 明显超限
  const overHeader = await reviewPackage(manifest, {
    env,
    logger: () => {},
    fetchImpl: async url => {
      assert.equal(url, manifest.dist.tarball);
      return new Response(new ReadableStream({ start() {} }), {
        headers: { 'content-length': String(55 * 1024 * 1024) },
      });
    },
  });
  assert.equal(overHeader.approved, false);
  assert.equal(overHeader.status, 'blocked');
  assert.equal(overHeader.summary, 'npm 发布包超过大小限制（当前 55 MiB，上限 50 MiB）。');

  // 2) Content-Length 仅超出 1 字节时回退到精确字节数，避免出现 50.00 MiB vs 50 MiB
  const overByOne = await reviewPackage(manifest, {
    env,
    logger: () => {},
    fetchImpl: async () => new Response(new ReadableStream({ start() {} }), {
      headers: { 'content-length': String(MAX_DOWNLOAD_BYTES + 1) },
    }),
  });
  assert.equal(overByOne.approved, false);
  assert.equal(overByOne.status, 'blocked');
  assert.match(overByOne.summary, /当前 52428801 字节，上限 50 MiB（52428800 字节）/);

  // 3) 无 Content-Length 时流式截断并取消读取
  const chunk = Buffer.alloc(1024 * 1024);
  let emitted = 0;
  let cancelled = false;
  const overStream = await reviewPackage(manifest, {
    env,
    logger: () => {},
    fetchImpl: async () => new Response(new ReadableStream({
      pull(controller) {
        emitted++;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    }, { highWaterMark: 0 })),
  });
  assert.equal(overStream.approved, false);
  assert.equal(overStream.status, 'blocked');
  assert.equal(overStream.summary, 'npm 发布包超过大小限制（上限 50 MiB）。');
  assert.equal(cancelled, true);
  assert.equal(emitted, 51);
});

test('gzip 解压后超过 128 MiB 上限时阻断并提示上限，损坏的 gzip 仍返回 error', async () => {
  const hugeCompressed = gzipSync(Buffer.alloc(MAX_ARCHIVE_BYTES + 1024 * 1024), { level: 1 });
  assert.ok(hugeCompressed.length < 1024 * 1024, 'zero-filled archive should compress tightly');
  const hugeManifest = manifestFor(hugeCompressed);
  const overArchive = await reviewPackage(hugeManifest, {
    env,
    logger: () => {},
    fetchImpl: async url => {
      assert.equal(url, hugeManifest.dist.tarball);
      return new Response(hugeCompressed);
    },
  });
  assert.equal(overArchive.approved, false);
  assert.equal(overArchive.status, 'blocked');
  assert.equal(overArchive.summary, 'npm 发布包解压后超过大小限制（上限 128 MiB）。');

  const corrupt = Buffer.from('not-a-gzip-stream');
  const corruptManifest = manifestFor(corrupt);
  const corruptResult = await reviewPackage(corruptManifest, {
    env,
    logger: () => {},
    fetchImpl: async () => new Response(corrupt),
  });
  assert.equal(corruptResult.approved, false);
  assert.equal(corruptResult.status, 'error');
  assert.equal(corruptResult.summary, 'npm 发布包 gzip 格式无效或已损坏。');
});

test('归档内单个文件超过 8 MiB 上限时阻断并提示具体大小', async () => {
  const tar = buildTar({
    'package.json': JSON.stringify(packageJson),
    'assets/huge.bin': Buffer.alloc(9 * 1024 * 1024),
  });
  const compressed = gzipSync(tar, { level: 1 });
  const manifest = manifestFor(compressed);
  const result = await reviewPackage(manifest, {
    env,
    logger: () => {},
    fetchImpl: async url => {
      assert.equal(url, manifest.dist.tarball);
      return new Response(compressed);
    },
  });
  assert.equal(result.approved, false);
  assert.equal(result.status, 'blocked');
  assert.equal(result.summary, '发布包的单个文件超过检查大小限制（当前 9 MiB，上限 8 MiB）。');
});
