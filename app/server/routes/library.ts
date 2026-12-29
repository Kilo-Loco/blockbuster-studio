import { Hono } from 'hono';
import { assets as assetsRepo, characters as charactersRepo, locations as locationsRepo, loras as lorasRepo, styles as stylesRepo } from '../db';
import { defaultLocationMap } from '../../shared/camera';
import { CHARACTER_COLORS, aspectError } from '../../shared/presets';
import { emit } from '../events';
import { importCharacterPack } from '../character_pack';
import { enqueue } from '../pipeline/queue';
import { isVoiceReady } from '../system';
import { withStatusUrl } from '../pipeline/wait';
import { DEFAULT_VOICE_LANGUAGE, queueLinesForCharacter, queueVoiceDesign } from '../voice/lines';
import { detectSourceFromUrl, parseImportUrl } from '../loras/import';
import type { LoraImportRequest, LoraTrainRequest, CharacterBuildRequest } from '../../shared/types';

export const libraryRoutes = new Hono();

// ───────────────────────────── characters ─────────────────────────────

libraryRoutes.get('/api/characters', (c) => c.json(charactersRepo.list()));

libraryRoutes.post('/api/characters', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (body.kind !== undefined && body.kind !== 'person' && body.kind !== 'prop') {
    return c.json({ error: `kind must be "person" or "prop" (got ${JSON.stringify(body.kind)})` }, 400);
  }
  const existing = charactersRepo.list().length;
  const color = body.color ?? CHARACTER_COLORS[existing % CHARACTER_COLORS.length];
  const character = charactersRepo.create({ ...body, color });
  emit({ type: 'character', character });
  return c.json(character);
});

// Import a character pack (the ZIP from POST /api/characters/:id/export): a new character with its images, voice
// and LoRA, ids re-pointed. Packs carry a LoRA file, so the limit is well above the media upload's.
const MAX_PACK_BYTES = 2 * 1024 ** 3;
libraryRoutes.post('/api/characters/import', async (c) => {
  const body = await c.req.parseBody();
  const file = body.file;
  if (!(file instanceof File)) return c.json({ error: 'missing file' }, 400);
  if (file.size > MAX_PACK_BYTES) return c.json({ error: 'file too large' }, 400);
  try {
    const character = await importCharacterPack(Buffer.from(await file.arrayBuffer()));
    return c.json(character, 201);
  } catch (err) {
    return c.json({ error: err instanceof Error ? err.message : String(err) }, 422);
  }
});

libraryRoutes.get('/api/characters/:id', (c) => {
  const character = charactersRepo.get(c.req.param('id'));
  if (!character) return c.json({ error: 'not found' }, 404);
  return c.json(character);
});

libraryRoutes.patch('/api/characters/:id', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (body.kind !== undefined && body.kind !== 'person' && body.kind !== 'prop') {
    return c.json({ error: `kind must be "person" or "prop" (got ${JSON.stringify(body.kind)})` }, 400);
  }
  const updated = charactersRepo.update(c.req.param('id'), body);
  if (!updated) return c.json({ error: 'not found' }, 404);
  emit({ type: 'character', character: updated });
  return c.json(updated);
});

libraryRoutes.delete('/api/characters/:id', (c) => {
  charactersRepo.delete(c.req.param('id'));
  return c.json({ ok: true });
});

libraryRoutes.post('/api/characters/:id/references', async (c) => {
  const id = c.req.param('id');
  const character = charactersRepo.get(id);
  if (!character) return c.json({ error: 'not found' }, 404);
  const body = await c.req.json().catch(() => ({}));
  // attach:false renders candidate looks for the character builder: they stay in the job's outputs until one is chosen.
  const job = enqueue({
    type: 'character_refs',
    title: body.attach === false ? `Looks: ${character.name}` : `Reference sheet: ${character.name}`,
    params: { characterId: id, count: body.count ?? 4, prompt: body.prompt, aspect: '1:1', attach: body.attach },
  });
  return c.json(job);
});

// The character builder: from one chosen look, the sheets, a varied training set and (unless train:false) the LoRA,
// as one queue job (pipeline/character_build.ts).
libraryRoutes.post('/api/characters/:id/build', async (c) => {
  const character = charactersRepo.get(c.req.param('id'));
  if (!character) return c.json({ error: 'not found' }, 404);
  const body = (await c.req.json().catch(() => ({}))) as Partial<CharacterBuildRequest>;
  if (!body.lookAssetId) return c.json({ error: 'lookAssetId is required: the image the character is built from' }, 400);
  const look = assetsRepo.get(body.lookAssetId);
  if (!look || look.kind !== 'image') return c.json({ error: 'lookAssetId must be an existing image asset' }, 400);
  const job = enqueue({
    type: 'character_build',
    title: `Build character: ${character.name}`,
    params: { characterId: character.id, ...body },
  });
  // The look is the character's primary image from now on (the card shows it while the build runs).
  const updated = charactersRepo.update(character.id, { referenceAssetIds: [look.id, ...character.referenceAssetIds.filter((a) => a !== look.id)] });
  if (updated) emit({ type: 'character', character: updated });
  return c.json(job, 202);
});

/** Sheet-ready four-view turnaround (person or prop) on plain mid-grey, for the scene reference-sheet builder. */
libraryRoutes.post('/api/characters/:id/turnaround', (c) => {
  const character = charactersRepo.get(c.req.param('id'));
  if (!character) return c.json({ error: 'not found' }, 404);
  const job = enqueue({ type: 'character_turnaround', title: `Turnaround: ${character.name}`, params: { characterId: character.id } });
  return c.json(withStatusUrl(job), 202);
});

/** Sheet-ready 1:1 face close-up on the same grey (people only). */
libraryRoutes.post('/api/characters/:id/face', (c) => {
  const character = charactersRepo.get(c.req.param('id'));
  if (!character) return c.json({ error: 'not found' }, 404);
  if ((character.kind ?? 'person') === 'prop') return c.json({ error: 'Props have no face close-up' }, 400);
  const job = enqueue({ type: 'character_face', title: `Face reference: ${character.name}`, params: { characterId: character.id } });
  return c.json(withStatusUrl(job), 202);
});

// Voices (Qwen3-TTS). A designed voice is rendered by a job; an uploaded clip becomes the voice directly.

libraryRoutes.post('/api/characters/:id/voice', async (c) => {
  const character = charactersRepo.get(c.req.param('id'));
  if (!character) return c.json({ error: 'not found' }, 404);
  const body = await c.req.json().catch(() => ({}));
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  if (!description) return c.json({ error: 'Describe the voice, e.g. "gravelly, tired man in his 60s, slow drawl"' }, 400);
  if (!(await isVoiceReady())) return c.json({ error: 'The voice engine is still downloading' }, 409);
  const language = typeof body.language === 'string' && body.language ? body.language : undefined;
  return c.json(withStatusUrl(queueVoiceDesign(character, description, language)), 202);
});

libraryRoutes.put('/api/characters/:id/voice', async (c) => {
  const character = charactersRepo.get(c.req.param('id'));
  if (!character) return c.json({ error: 'not found' }, 404);
  const body = await c.req.json().catch(() => ({}));
  const clip = typeof body.assetId === 'string' ? assetsRepo.get(body.assetId) : undefined;
  if (!clip || clip.kind !== 'audio') return c.json({ error: 'Upload a voice clip first (assetId of an audio upload)' }, 400);
  const updated = charactersRepo.update(character.id, {
    voice: {
      source: 'cloned',
      refAssetId: clip.id,
      refText: typeof body.transcript === 'string' ? body.transcript.trim() : '',
      language: typeof body.language === 'string' && body.language ? body.language : character.voice?.language ?? DEFAULT_VOICE_LANGUAGE,
      updatedAt: new Date().toISOString(),
    },
  });
  if (updated) emit({ type: 'character', character: updated });
  if (await isVoiceReady()) queueLinesForCharacter(character.id);
  return c.json(updated);
});

libraryRoutes.delete('/api/characters/:id/voice', (c) => {
  const updated = charactersRepo.update(c.req.param('id'), { voice: undefined });
  if (!updated) return c.json({ error: 'not found' }, 404);
  emit({ type: 'character', character: updated });
  return c.json(updated);
});

/** A test line in the character's voice; the job's output is the audio asset. */
libraryRoutes.post('/api/characters/:id/voice/preview', async (c) => {
  const character = charactersRepo.get(c.req.param('id'));
  if (!character) return c.json({ error: 'not found' }, 404);
  if (!character.voice) return c.json({ error: `${character.name} has no voice yet` }, 400);
  const body = await c.req.json().catch(() => ({}));
  const text = typeof body.text === 'string' ? body.text.trim().slice(0, 500) : '';
  if (!text) return c.json({ error: 'Type something to say' }, 400);
  if (!(await isVoiceReady())) return c.json({ error: 'The voice engine is still downloading' }, 409);
  const job = enqueue({ type: 'dialogue_line', title: `Preview: ${character.name}`, params: { characterId: character.id, text } });
  return c.json(withStatusUrl(job), 202);
});

// ───────────────────────────── locations ─────────────────────────────

libraryRoutes.get('/api/locations', (c) => c.json(locationsRepo.list()));

libraryRoutes.post('/api/locations', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const location = locationsRepo.create({ ...body, map: body.map ?? defaultLocationMap() });
  emit({ type: 'location', location });
  return c.json(location);
});

libraryRoutes.get('/api/locations/:id', (c) => {
  const location = locationsRepo.get(c.req.param('id'));
  if (!location) return c.json({ error: 'not found' }, 404);
  return c.json(location);
});

libraryRoutes.patch('/api/locations/:id', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const updated = locationsRepo.update(c.req.param('id'), body);
  if (!updated) return c.json({ error: 'not found' }, 404);
  emit({ type: 'location', location: updated });
  return c.json(updated);
});

libraryRoutes.delete('/api/locations/:id', (c) => {
  locationsRepo.delete(c.req.param('id'));
  return c.json({ ok: true });
});

libraryRoutes.post('/api/locations/:id/establishing', async (c) => {
  const id = c.req.param('id');
  const location = locationsRepo.get(id);
  if (!location) return c.json({ error: 'not found' }, 404);
  const body = await c.req.json().catch(() => ({}));
  const badAspect = body.aspect === undefined ? undefined : aspectError(body.aspect);
  if (badAspect) return c.json({ error: badAspect }, 400);
  const job = enqueue({
    type: 'location_establishing',
    title: `Establishing shot: ${location.name}`,
    params: { locationId: id, prompt: body.prompt, aspect: body.aspect ?? '16:9' },
  });
  return c.json(job);
});

libraryRoutes.post('/api/locations/:id/angles', async (c) => {
  const id = c.req.param('id');
  const location = locationsRepo.get(id);
  if (!location) return c.json({ error: 'not found' }, 404);
  if (!location.establishingAssetId) return c.json({ error: 'location has no establishing image' }, 400);
  const body = await c.req.json().catch(() => ({}));
  if (!body.angle) return c.json({ error: 'missing angle' }, 400);
  const job = enqueue({
    type: 'location_angle',
    title: `Angle view: ${location.name}`,
    params: { locationId: id, angle: body.angle },
  });
  return c.json(job);
});

// ───────────────────────────── styles ─────────────────────────────

libraryRoutes.get('/api/styles', (c) => c.json(stylesRepo.list()));

libraryRoutes.post('/api/styles', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const style = stylesRepo.create(body);
  return c.json(style);
});

libraryRoutes.get('/api/styles/:id', (c) => {
  const style = stylesRepo.get(c.req.param('id'));
  if (!style) return c.json({ error: 'not found' }, 404);
  return c.json(style);
});

libraryRoutes.patch('/api/styles/:id', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const updated = stylesRepo.update(c.req.param('id'), body);
  if (!updated) return c.json({ error: 'not found' }, 404);
  return c.json(updated);
});

libraryRoutes.delete('/api/styles/:id', (c) => {
  stylesRepo.delete(c.req.param('id'));
  return c.json({ ok: true });
});

// ───────────────────────────── loras ─────────────────────────────

libraryRoutes.get('/api/loras', (c) => {
  const family = c.req.query('family');
  const all = lorasRepo.list(family);
  // Bundled speed LoRAs (lightning, angles) are not user-manageable; hide them.
  return c.json(all.filter((l) => l.source !== 'bundled'));
});

libraryRoutes.post('/api/loras/import', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as LoraImportRequest;
  if (!body.url) return c.json({ error: 'missing url' }, 400);
  // parseImportUrl only resolves the source + (for Civitai) which id the URL pins; the actual
  // baseModel → family mapping happens inside the lora_download runner once it has fetched the
  // Civitai/HF metadata, and patches the Lora row's family after the fact if it differs.
  parseImportUrl(body.url);
  const source = detectSourceFromUrl(body.url);
  const lora = lorasRepo.create({
    name: body.name ?? 'Imported LoRA',
    filename: '',
    family: body.family ?? 'zimage',
    kind: body.kind ?? 'other',
    triggerWord: body.triggerWord,
    source,
    sourceUrl: body.url,
    status: 'downloading',
  });
  emit({ type: 'lora', lora });
  const job = enqueue({
    type: 'lora_download',
    title: `Download LoRA: ${lora.name}`,
    params: { loraId: lora.id, url: body.url, name: body.name, family: body.family, kind: body.kind, triggerWord: body.triggerWord },
  });
  return c.json({ ...lora, jobId: job.id });
});

libraryRoutes.post('/api/loras/upload', async (c) => {
  const body = await c.req.parseBody();
  const file = body.file;
  if (!(file instanceof File)) return c.json({ error: 'missing file' }, 400);
  const { MODELS_DIR } = await import('../config');
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const family = typeof body.family === 'string' ? body.family : 'zimage';
  const kind = typeof body.kind === 'string' ? body.kind : 'other';
  const name = typeof body.name === 'string' ? body.name : file.name;
  const triggerWord = typeof body.triggerWord === 'string' ? body.triggerWord : undefined;
  const safeName = file.name.replace(/[^A-Za-z0-9._-]/g, '_');
  const dir = path.join(MODELS_DIR, 'loras');
  await fs.mkdir(dir, { recursive: true });
  const buf = Buffer.from(await file.arrayBuffer());
  await fs.writeFile(path.join(dir, safeName), buf);
  const lora = lorasRepo.create({
    name,
    filename: safeName,
    family: family as never,
    kind: kind as never,
    triggerWord,
    source: 'upload',
    status: 'ready',
    sizeBytes: buf.length,
  });
  emit({ type: 'lora', lora });
  return c.json(lora);
});

libraryRoutes.post('/api/loras/train', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as LoraTrainRequest;
  if (!body.name || !body.triggerWord || !body.assetIds?.length) return c.json({ error: 'missing required fields' }, 400);
  const job = enqueue({ type: 'lora_train', title: `Train LoRA: ${body.name}`, params: { ...body } });
  return c.json(job);
});

libraryRoutes.patch('/api/loras/:id', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const updated = lorasRepo.update(c.req.param('id'), body);
  if (!updated) return c.json({ error: 'not found' }, 404);
  emit({ type: 'lora', lora: updated });
  return c.json(updated);
});

libraryRoutes.delete('/api/loras/:id', (c) => {
  lorasRepo.delete(c.req.param('id'));
  return c.json({ ok: true });
});
