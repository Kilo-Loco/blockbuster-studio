import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { Hono } from 'hono';
import { assets as assetsRepo, newId } from '../db';
import { DATA_DIR } from '../config';
import { emit } from '../events';
import { cropImage, imageSize, normalizeAudio, normalizeVideo, probeImageSize, saveAsset } from '../pipeline/media';
import { isAuthenticated } from '../auth';
import { reviewImage, reviewParams } from '../pipeline/review';
import { signedPath, signedUploadPath, verifyLink, verifyUploadLink } from '../links';
import type { Context } from 'hono';
import type { Asset, AssetKind, ID } from '../../shared/types';

const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;

// Per-link budget for the public signed-upload route: a link can carry a bounded number of files, a bounded
// total size and a bounded number of concurrent uploads (a 15-minute credential-free link must not become a
// memory/ffmpeg exhaustion channel). The budget is reserved before a body is read and committed on success.
const LINK_UPLOAD_MAX_FILES = 20;
const LINK_UPLOAD_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const LINK_UPLOAD_MAX_IN_FLIGHT = 2;
const linkUsage = new Map<string, { files: number; bytes: number; inFlight: number; expiresAt: number }>();

function linkEntry(exp: string, sig: string) {
  const key = `${exp}.${sig}`;
  const expiresAt = Number(exp) * 1000;
  if (linkUsage.size > 1000) {
    const now = Date.now();
    for (const [k, e] of linkUsage) if (e.expiresAt <= now && e.inFlight === 0) linkUsage.delete(k);
  }
  const entry = linkUsage.get(key);
  if (entry && entry.expiresAt <= Date.now() && entry.inFlight === 0) {
    linkUsage.delete(key);
    return { key, files: 0, bytes: 0, inFlight: 0, expiresAt };
  }
  return { key, ...(entry ?? { files: 0, bytes: 0, inFlight: 0, expiresAt }) };
}

/** Reserve one file slot under the link budget. Returns null when the budget is used up. */
function reserveLinkBudget(exp: string, sig: string, reservedBytes: number): { key: string; expiresAt: number; reservedBytes: number } | null {
  const entry = linkEntry(exp, sig);
  if (entry.inFlight >= LINK_UPLOAD_MAX_IN_FLIGHT) return null;
  if (entry.files >= LINK_UPLOAD_MAX_FILES) return null;
  if (entry.bytes + reservedBytes > LINK_UPLOAD_MAX_BYTES) return null;
  linkUsage.set(entry.key, {
    files: entry.files, bytes: entry.bytes + reservedBytes, inFlight: entry.inFlight + 1, expiresAt: entry.expiresAt,
  });
  return { key: entry.key, expiresAt: entry.expiresAt, reservedBytes };
}

function releaseLinkBudget(key: string, expiresAt: number, reservedBytes: number) {
  const entry = linkUsage.get(key);
  if (!entry) return;
  entry.inFlight = Math.max(0, entry.inFlight - 1);
  entry.bytes = Math.max(0, entry.bytes - reservedBytes);
  entry.expiresAt = expiresAt;
  if (entry.inFlight === 0 && entry.expiresAt <= Date.now()) linkUsage.delete(key);
  else linkUsage.set(key, entry);
}

function commitLinkBudget(key: string, expiresAt: number, reservedBytes: number, actualBytes: number) {
  const entry = linkUsage.get(key);
  if (!entry) return;
  entry.inFlight = Math.max(0, entry.inFlight - 1);
  entry.files++;
  entry.bytes = Math.max(0, entry.bytes - reservedBytes + actualBytes);
  entry.expiresAt = expiresAt;
  linkUsage.set(key, entry);
}

/** The path as the caller reaches this pod (through Runpod's proxy or directly). */
function absoluteUrl(c: Context, urlPath: string): string {
  const proto = c.req.header('x-forwarded-proto') ?? new URL(c.req.url).protocol.replace(':', '');
  const host = c.req.header('x-forwarded-host') ?? c.req.header('host');
  return host ? `${proto}://${host}${urlPath}` : urlPath;
}

function contentTypeFor(file: string): string {
  const ext = path.extname(file).toLowerCase();
  return (
    {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.webp': 'image/webp',
      '.gif': 'image/gif',
      '.mp4': 'video/mp4',
      '.webm': 'video/webm',
      '.wav': 'audio/wav',
    }[ext] ?? 'application/octet-stream'
  );
}

export const mediaRoutes = new Hono();

// /media/* requires auth (checked manually here since this router is mounted before the global
// auth middleware's public-path allowlist, which excludes /media/*).
/** Stream a file under DATA_DIR/media, honouring Range requests (video scrubbing, resumable downloads). */
async function serveMediaFile(c: Context, rel: string, downloadName?: string) {
  const filePath = path.join(DATA_DIR, 'media', rel);
  if (!filePath.startsWith(path.join(DATA_DIR, 'media') + path.sep)) return c.json({ error: 'not found' }, 404);
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    return c.json({ error: 'not found' }, 404);
  }
  const contentType = contentTypeFor(filePath);
  if (downloadName) c.header('Content-Disposition', `attachment; filename="${downloadName.replace(/[^\w.-]/g, '_')}"`);
  const range = c.req.header('range');
  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    const start = match?.[1] ? Number(match[1]) : 0;
    const end = match?.[2] ? Number(match[2]) : stat.size - 1;
    const chunkSize = end - start + 1;
    const stream = Readable.toWeb(fs.createReadStream(filePath, { start, end })) as ReadableStream;
    c.header('Content-Range', `bytes ${start}-${end}/${stat.size}`);
    c.header('Accept-Ranges', 'bytes');
    c.header('Content-Length', String(chunkSize));
    c.header('Content-Type', contentType);
    c.status(206);
    return c.body(stream);
  }
  c.header('Content-Length', String(stat.size));
  c.header('Content-Type', contentType);
  c.header('Accept-Ranges', 'bytes');
  const stream = Readable.toWeb(fs.createReadStream(filePath)) as ReadableStream;
  return c.body(stream);
}

// /media/* requires auth (checked manually here since this router is mounted before the global
// auth middleware's public-path allowlist, which excludes /media/*).
mediaRoutes.get('/media/*', async (c) => {
  // Media paths are content-addressed by asset id and never rewritten, so let the browser keep them.
  c.header('Cache-Control', 'private, max-age=31536000, immutable');
  if (!isAuthenticated(c)) return c.json({ error: 'unauthorized' }, 401);
  return serveMediaFile(c, decodeURIComponent(c.req.path.replace(/^\/media\//, '')));
});

// Signed link (POST /api/assets/:id/link): no cookie or token, only a valid, unexpired signature.
mediaRoutes.get('/dl/:id/:exp/:sig/:name', async (c) => {
  const { id, exp, sig, name } = c.req.param();
  if (!verifyLink(id, exp, sig)) return c.json({ error: 'This link is invalid or has expired. Ask for a new one.' }, 403);
  const asset = assetsRepo.get(id);
  if (!asset) return c.json({ error: 'not found' }, 404);
  c.header('Cache-Control', 'private, no-store');
  return serveMediaFile(c, asset.file, name);
});

mediaRoutes.post('/api/assets/:id/link', (c) => {
  const asset = assetsRepo.get(c.req.param('id'));
  if (!asset) return c.json({ error: 'not found' }, 404);
  const { path: linkPath, expiresAt } = signedPath(asset.id, `${asset.kind === 'video' ? 'clip' : 'image'}-${asset.id}${path.extname(asset.file)}`);
  return c.json({ url: absoluteUrl(c, linkPath), path: linkPath, expiresAt, bytes: fs.statSync(path.join(DATA_DIR, 'media', asset.file), { throwIfNoEntry: false })?.size });
});

// A small JPEG for review: n evenly spaced frames of a video tiled into one image, or a downscaled image.
mediaRoutes.get('/api/assets/:id/frames', async (c) => {
  const asset = assetsRepo.get(c.req.param('id'));
  if (!asset) return c.json({ error: 'not found' }, 404);
  const { n, width } = reviewParams(c.req.query('n'), c.req.query('width'));
  try {
    const sheet = await reviewImage(asset, n, width);
    c.header('Content-Type', 'image/jpeg');
    c.header('Cache-Control', 'private, max-age=3600');
    c.header('X-Frame-Times', sheet.times.join(','));
    c.header('X-Grid', `${sheet.columns}x${sheet.rows}`);
    return c.body(new Uint8Array(sheet.bytes));
  } catch (err) {
    return c.json({ error: `Could not make the preview: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}` }, 422);
  }
});

/** Stream a request body to a temp file with a hard byte cap. Returns the file and size, or null when the cap is exceeded. */
async function streamBodyToFile(req: Request, cap: number): Promise<{ file: string; bytes: number } | null> {
  const reader = req.body?.getReader();
  if (!reader) return null;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'bb-up-'));
  const file = path.join(dir, 'body');
  const out = await fsp.open(file, 'w');
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel().catch(() => undefined);
        await out.close().catch(() => undefined);
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
        return null;
      }
      await out.write(Buffer.from(value));
    }
    await out.close();
    if (total === 0) {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      return null;
    }
    return { file, bytes: total };
  } catch (err) {
    await out.close().catch(() => undefined);
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

const soundtrackUse = (v: unknown) => (v === 'soundtrack' ? 'soundtrack' : 'voice');

/** Store an uploaded file as an asset, normalized to formats every browser and ComfyUI can read. */
async function storeUpload(kind: AssetKind, bytes: Buffer, ext: string, opts: { projectId?: ID; use?: 'voice' | 'soundtrack' } = {}): Promise<Asset | { error: string }> {
  const { projectId } = opts;
  if (kind === 'audio') {
    // Voice clips are stored as 24 kHz mono WAV (what the voice engine clones from); use 'soundtrack' keeps music whole.
    const wav = await normalizeAudio(bytes, ext, opts.use);
    if (!wav) return { error: 'Could not read that audio file' };
    return saveAsset({ kind, origin: 'upload', ext: 'wav', bytes: wav, projectId });
  }
  if (kind === 'video') {
    // Normalize recordings (browser WebM, iPhone MOV/HEVC, …) to H.264/AAC MP4 so every browser can play
    // them and ComfyUI can read them. Caps for those: MAX_UPLOAD_VIDEO_SEC, 1080p on the long side. A video that
    // already plays everywhere (a finished film) is kept as it is, whole.
    const converted = await normalizeVideo(bytes, ext);
    if (converted) [bytes, ext] = [converted, 'mp4'];
  }
  // saveAsset probes size/duration/fps and makes thumbnails (same path as generated media).
  const asset = await saveAsset({ kind, origin: 'upload', ext, bytes, projectId });
  emit({ type: 'asset', asset });
  return asset;
}

mediaRoutes.post('/api/uploads', async (c) => {
  const body = await c.req.parseBody();
  const file = body.file;
  if (!(file instanceof File)) return c.json({ error: 'missing file' }, 400);
  if (file.size > MAX_UPLOAD_BYTES) return c.json({ error: 'file too large' }, 400);
  const projectId = typeof body.projectId === 'string' ? body.projectId : undefined;
  const kind = (['video', 'image', 'audio'] as const).find((k) => file.type.startsWith(`${k}/`));
  if (!kind) return c.json({ error: 'unsupported file type' }, 400);
  const ext = (path.extname(file.name) || (kind === 'video' ? '.mp4' : kind === 'image' ? '.png' : '')).replace('.', '').toLowerCase();
  const stored = await storeUpload(kind, Buffer.from(await file.arrayBuffer()), ext, { projectId, use: soundtrackUse(body.use) });
  return 'error' in stored ? c.json(stored, 422) : c.json(stored);
});

/** File types an upload link takes; the name decides, since `curl -T` sends no content type. */
const LINK_UPLOAD_KINDS: Record<string, AssetKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', webp: 'image',
  mp4: 'video', mov: 'video', webm: 'video',
  wav: 'audio', mp3: 'audio', m4a: 'audio',
};

// A link that takes files without the agent token, so an agent on another machine can send a picture with one curl.
mediaRoutes.post('/api/uploads/link', (c) => {
  const { path: uploadPath, expiresAt } = signedUploadPath();
  return c.json({ url: absoluteUrl(c, uploadPath), path: uploadPath, expiresAt });
});

mediaRoutes.put('/up/:exp/:sig/:name', async (c) => {
  const { exp, sig, name } = c.req.param();
  if (!verifyUploadLink(exp, sig)) return c.json({ error: 'This link is invalid or has expired. Ask for a new one.' }, 403);
  const ext = path.extname(name).replace('.', '').toLowerCase();
  const kind = LINK_UPLOAD_KINDS[ext];
  if (!kind) return c.json({ error: `The file name must end in ${Object.keys(LINK_UPLOAD_KINDS).join(', ')} (got "${name}")` }, 400);
  // Reserve budget before accepting any body: the in-flight cap bounds how many bodies are read at once, and the
  // reserved bytes keep the file/GB ceiling honest under parallel PUTs. (Content-Length is advisory only.)
  const contentLength = Number(c.req.header('content-length') ?? 0);
  if (contentLength > MAX_UPLOAD_BYTES) return c.json({ error: 'file too large' }, 400);
  const reservation = reserveLinkBudget(exp, sig, contentLength > 0 ? contentLength : MAX_UPLOAD_BYTES);
  if (!reservation) return c.json({ error: 'This upload link is full or busy (2 concurrent / 20 files / 2 GB). Ask for a new one.' }, 429);
  let streamed: { file: string; bytes: number } | null = null;
  try {
    streamed = await streamBodyToFile(c.req.raw, MAX_UPLOAD_BYTES);
  } catch {
    releaseLinkBudget(reservation.key, reservation.expiresAt, reservation.reservedBytes);
    return c.json({ error: 'could not read the body' }, 400);
  }
  if (!streamed) {
    releaseLinkBudget(reservation.key, reservation.expiresAt, reservation.reservedBytes);
    return c.json({ error: 'file too large or empty' }, 400);
  }
  let bytes: Buffer;
  try {
    bytes = await fsp.readFile(streamed.file);
  } catch {
    releaseLinkBudget(reservation.key, reservation.expiresAt, reservation.reservedBytes);
    return c.json({ error: 'Could not read that file' }, 422);
  } finally {
    await fsp.rm(path.dirname(streamed.file), { recursive: true, force: true }).catch(() => undefined);
  }
  if (kind === 'image' && !(await imageSize(bytes))) {
    releaseLinkBudget(reservation.key, reservation.expiresAt, reservation.reservedBytes);
    return c.json({ error: 'Could not read that image' }, 422);
  }
  let stored: Awaited<ReturnType<typeof storeUpload>>;
  try {
    stored = await storeUpload(kind, bytes, ext, { use: soundtrackUse(c.req.query('use')) });
  } catch {
    releaseLinkBudget(reservation.key, reservation.expiresAt, reservation.reservedBytes);
    return c.json({ error: 'Could not read that file' }, 422);
  }
  if ('error' in stored) {
    releaseLinkBudget(reservation.key, reservation.expiresAt, reservation.reservedBytes);
    return c.json(stored, 422);
  }
  commitLinkBudget(reservation.key, reservation.expiresAt, reservation.reservedBytes, bytes.length);
  return c.json(stored, 201);
});

// Cut a region out of an image into a new one, enlarged so it is big enough to use as a reference.
mediaRoutes.post('/api/assets/:id/crop', async (c) => {
  const asset = assetsRepo.get(c.req.param('id'));
  if (!asset) return c.json({ error: 'not found' }, 404);
  if (asset.kind !== 'image') return c.json({ error: 'only images can be cropped' }, 400);
  const body = await c.req.json().catch(() => ({}));
  const box = { x: body.x, y: body.y, w: body.w, h: body.h };
  if (Object.values(box).some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0) || box.w <= 0 || box.h <= 0 || box.x + box.w > 1.001 || box.y + box.h > 1.001) {
    return c.json({ error: 'x, y, w and h must be fractions of the image (0 to 1) that stay inside it' }, 400);
  }
  const longSide = body.longSide ?? 1024;
  if (!Number.isInteger(longSide) || longSide < 64 || longSide > 4096) return c.json({ error: 'longSide must be a whole number from 64 to 4096' }, 400);
  try {
    const bytes = await cropImage(path.join(DATA_DIR, 'media', asset.file), box, longSide);
    const cropped = await saveAsset({ kind: 'image', origin: asset.origin === 'upload' ? 'upload' : 'generated', ext: 'png', bytes, projectId: asset.projectId, params: { croppedFrom: asset.id, ...box } });
    emit({ type: 'asset', asset: cropped });
    return c.json(cropped, 201);
  } catch (err) {
    console.error('[crop]', err);
    return c.json({ error: 'Could not crop that image' }, 422);
  }
});

mediaRoutes.get('/api/assets', (c) => {
  const q = c.req.query();
  const result = assetsRepo.list({
    kind: q.kind,
    favorite: q.favorite === '1',
    projectId: q.projectId,
    shotId: q.shotId,
    q: q.q,
    cursor: q.cursor,
    limit: q.limit ? Number(q.limit) : undefined,
  });
  return c.json(result);
});

mediaRoutes.get('/api/assets/:id', (c) => {
  const asset = assetsRepo.get(c.req.param('id'));
  if (!asset) return c.json({ error: 'not found' }, 404);
  return c.json(asset);
});

mediaRoutes.patch('/api/assets/:id', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const updated = assetsRepo.update(c.req.param('id'), { favorite: Boolean(body.favorite) });
  if (!updated) return c.json({ error: 'not found' }, 404);
  emit({ type: 'asset', asset: updated });
  return c.json(updated);
});

mediaRoutes.delete('/api/assets/:id', async (c) => {
  const id = c.req.param('id');
  const asset = assetsRepo.get(id);
  if (!asset) return c.json({ error: 'not found' }, 404);
  const filePath = path.join(DATA_DIR, 'media', asset.file);
  await fsp.rm(filePath, { force: true }).catch(() => undefined);
  if (asset.thumb) await fsp.rm(path.join(DATA_DIR, 'media', asset.thumb), { force: true }).catch(() => undefined);
  assetsRepo.delete(id);
  emit({ type: 'asset_deleted', id });
  return c.json({ ok: true });
});
