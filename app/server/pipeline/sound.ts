// Sound effects and film soundtracks.
// 'sound_effect': text → a stereo WAV with Stable Audio 3 (one-shot effects, ambience beds, music).
// 'soundtrack': lays timed sounds onto a finished video as one continuous track. The picture is copied, not
// re-encoded. A film's clips each come with their own generated sound, so its background jumps at every cut; one
// bed under the whole film plus effects placed on the action doesn't.
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { DATA_DIR } from '../config';
import { assets as assetsRepo, projects as projectsRepo } from '../db';
import { STABLE_AUDIO_MAX_SEC, buildStableAudio } from '../comfy/workflows';
import { isEngineAvailable } from '../system';
import { registerRunner } from './queue';
import { assetDiskPath, hasAudioStream, hasFfmpeg, resolveSeed, saveAsset } from './media';
import type { Asset } from '../../shared/types';

const execFileAsync = promisify(execFile);
const RATE = 48_000;
/** Every sound is saved with its peak here, so a cue's gainDb means the same thing for all of them. */
const PEAK_DB = -3;
const SILENCE_DB = -50;

export const SOUNDS_OFF = 'Sound effects need the Stable Audio 3 models. Set DOWNLOAD_SOUND_MODELS=true with Edit Pod in Runpod; they download on the next start.';

export const SoundSchema = z.object({
  prompt: z.string().trim().min(1).describe('What to hear: the source, material, space and distance ("heavy open hand slap on sheet metal, close, dry"). One sound per prompt'),
  durationSec: z.number().min(1).max(STABLE_AUDIO_MAX_SEC).describe(`Seconds, 1-${STABLE_AUDIO_MAX_SEC}. 1-4 for a single effect; for a bed, a few seconds longer than the film`),
  count: z.number().int().min(1).max(4).default(1).describe('Takes to choose from, each on its own seed'),
  seed: z.number().int().min(0).optional(),
  projectId: z.string().optional(),
});
export type SoundRequest = z.infer<typeof SoundSchema>;

export const CueSchema = z.object({
  assetId: z.string().describe('An audio asset: generate_sound output, or your own file uploaded with use=soundtrack (create_upload_link)'),
  startSec: z.number().min(0).optional().describe('When the sound starts, in seconds into the film (default 0)'),
  hitSec: z.number().min(0).optional().describe("Instead of startSec: the moment the sound's loudest point should land on, e.g. the frame a hand meets metal"),
  durationSec: z.number().positive().optional().describe('Play only this much of the sound (default: all of it)'),
  gainDb: z.number().min(-60).max(12).default(0).describe('Level in dB. Every generated sound peaks at -3 dB, so 0 is loud; beds usually sit at -20 to -12'),
  fadeInSec: z.number().min(0).max(60).default(0),
  fadeOutSec: z.number().min(0).max(60).default(0.05),
});
export type SoundCue = z.infer<typeof CueSchema>;

export const SoundtrackSchema = z
  .object({
    videoAssetId: z.string().optional().describe('The finished video'),
    projectId: z.string().optional().describe("Instead of videoAssetId: this project's exported film. The result becomes its exported film; running it again starts from the original export"),
    cues: z.array(CueSchema).min(1).max(100),
    keepOriginalSound: z.boolean().default(true).describe("Keep the video's own sound under the cues. Use false to replace it, but clips with spoken lines need it"),
    originalGainDb: z.number().min(-60).max(12).default(0),
  })
  .refine((v) => Boolean(v.videoAssetId) !== Boolean(v.projectId), { message: 'give either videoAssetId or projectId' })
  .refine((v) => v.cues.every((c) => c.startSec === undefined || c.hitSec === undefined), { message: 'a cue takes startSec or hitSec, not both' });
export type SoundtrackRequest = z.infer<typeof SoundtrackSchema>;

const ms = (sec: number) => Math.round(sec * 1000) / 1000;

/** Peak level (0..1) of interleaved stereo samples and when the loudest 20 ms starts. */
export function loudestMoment(samples: Float32Array, rate: number): { peak: number; atSec: number } {
  const step = Math.max(1, Math.round(rate / 50)) * 2;
  let peak = 0;
  let best = 0;
  let at = 0;
  for (let i = 0; i < samples.length; i += step) {
    let energy = 0;
    const end = Math.min(samples.length, i + step);
    for (let j = i; j < end; j++) {
      const v = Math.abs(samples[j]!);
      if (v > peak) peak = v;
      energy += v * v;
    }
    if (energy > best) {
      best = energy;
      at = i;
    }
  }
  return { peak, atSec: ms(at / 2 / rate) };
}

/** Where a cue lands: film time it starts at, how far into the sound it starts, and for how long. Null when no
 *  part of it falls inside the film. */
export function cuePlacement(
  cue: Pick<SoundCue, 'startSec' | 'hitSec' | 'durationSec'>,
  sound: { durationSec: number; peakAtSec: number },
  filmSec: number,
): { at: number; from: number; length: number } | null {
  const start = cue.hitSec !== undefined ? cue.hitSec - sound.peakAtSec : cue.startSec ?? 0;
  const from = Math.max(0, -start);
  const at = Math.max(0, start);
  const length = Math.min(cue.durationSec ?? Infinity, sound.durationSec - from, filmSec - at);
  return length > 0.01 ? { at: ms(at), from: ms(from), length: ms(length) } : null;
}

export interface PlacedCue {
  file: string;
  at: number;
  from: number;
  length: number;
  gainDb: number;
  fadeInSec: number;
  fadeOutSec: number;
}

/** ffmpeg arguments: every cue at its time and level (plus the video's own sound), under the untouched picture. */
export function soundtrackArgs(p: { video: string; out: string; durationSec: number; originalAudio: boolean; originalGainDb: number; cues: PlacedCue[] }): string[] {
  const format = `aresample=${RATE},aformat=sample_fmts=fltp:channel_layouts=stereo`;
  const parts = [`anullsrc=r=${RATE}:cl=stereo,atrim=duration=${p.durationSec.toFixed(3)}[bed]`];
  const mixed = ['[bed]'];
  if (p.originalAudio) {
    parts.push(`[0:a]${format},volume=${p.originalGainDb}dB[own]`);
    mixed.push('[own]');
  }
  p.cues.forEach((c, i) => {
    const fadeIn = Math.min(c.fadeInSec, c.length / 2);
    const fadeOut = Math.min(c.fadeOutSec, c.length / 2);
    const chain = [format, `atrim=start=${c.from.toFixed(3)}:duration=${c.length.toFixed(3)}`, 'asetpts=PTS-STARTPTS', `volume=${c.gainDb}dB`];
    if (fadeIn > 0) chain.push(`afade=t=in:d=${fadeIn.toFixed(3)}`);
    if (fadeOut > 0) chain.push(`afade=t=out:st=${(c.length - fadeOut).toFixed(3)}:d=${fadeOut.toFixed(3)}`);
    chain.push(`adelay=${Math.round(c.at * RATE)}S:all=1`);
    parts.push(`[${i + 1}:a]${chain.join(',')}[c${i}]`);
    mixed.push(`[c${i}]`);
  });
  // AAC can overshoot the limiter by more than 1 dB on dense hits, so it holds peaks at -3 dB, not just under full scale.
  parts.push(`${mixed.join('')}amix=inputs=${mixed.length}:duration=first:normalize=0,alimiter=limit=0.7:level=0[mix]`);
  return [
    '-y', '-loglevel', 'error', '-i', p.video,
    ...p.cues.flatMap((c) => ['-i', c.file]),
    '-filter_complex', parts.join(';'),
    '-map', '0:v:0', '-map', '[mix]',
    '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-ar', String(RATE), '-movflags', '+faststart', p.out,
  ];
}

/** Trims the lead-in silence, sets the peak level and returns a 48 kHz stereo WAV with the time of its loudest
 *  moment, which is what an agent (who can't hear it) lines up with the picture. */
async function finishSound(src: string, dir: string): Promise<{ wav: Buffer; peakAtSec: number }> {
  const raw = path.join(dir, 'sound.f32');
  const pcm = ['-f', 'f32le', '-ac', '2', '-ar', String(RATE)];
  await execFileAsync('ffmpeg', ['-y', '-loglevel', 'error', '-i', src, '-af', `silenceremove=start_periods=1:start_threshold=${SILENCE_DB}dB`, ...pcm, raw]);
  const bytes = await fs.readFile(raw);
  const samples = new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length - (bytes.length % 8)));
  const { peak, atSec } = loudestMoment(samples, RATE);
  if (peak <= 10 ** (SILENCE_DB / 20)) throw new Error('The model returned silence. Describe the sound differently or try another seed.');
  const gain = PEAK_DB - 20 * Math.log10(peak);
  const out = path.join(dir, 'sound.wav');
  await execFileAsync('ffmpeg', ['-y', '-loglevel', 'error', ...pcm, '-i', raw, '-af', `volume=${gain.toFixed(2)}dB`, '-c:a', 'pcm_s16le', out]);
  return { wav: await fs.readFile(out), peakAtSec: atSec };
}

async function workDir(jobId: string): Promise<string> {
  const dir = path.join(DATA_DIR, 'export', jobId);
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

registerRunner('sound_effect', async (job, ctx) => {
  const req = SoundSchema.parse(job.params);
  if (!(await hasFfmpeg())) throw new Error('ffmpeg is required for sound effects but was not found on PATH');
  if (!(await isEngineAvailable(ctx.comfy, 'sound'))) throw new Error(SOUNDS_OFF);
  const dir = await workDir(job.id);
  try {
    for (let i = 0; i < req.count; i++) {
      const seed = req.seed !== undefined ? req.seed + i : resolveSeed();
      const workflow = buildStableAudio({ prompt: req.prompt, seconds: req.durationSec, seed });
      const promptId = await ctx.comfy.queuePrompt(workflow);
      await ctx.comfy.waitFor(promptId, workflow, (frac) => ctx.setProgress((i + frac) / req.count, req.count > 1 ? `Making sound ${i + 1}/${req.count}` : 'Making sound'));
      if (ctx.isCanceled()) return;
      const [file] = await ctx.comfy.getOutputs(promptId);
      if (!file) throw new Error('The sound model produced no output');
      const src = path.join(dir, `raw${path.extname(file.filename)}`);
      await fs.writeFile(src, await ctx.comfy.downloadOutput(file));
      const { wav, peakAtSec } = await finishSound(src, dir);
      const asset = await saveAsset({ kind: 'audio', origin: 'generated', ext: 'wav', bytes: wav, prompt: req.prompt, engine: 'sound', params: { ...req, seed, peakAtSec }, jobId: job.id, projectId: req.projectId });
      ctx.addOutput(asset.id);
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/** The video a soundtrack request is for. A project's film that already has a soundtrack resolves to the export
 *  underneath it, so changing the cues doesn't stack a second soundtrack on the first. */
export function soundtrackVideo(req: Pick<SoundtrackRequest, 'videoAssetId' | 'projectId'>): Asset {
  let id = req.videoAssetId;
  if (req.projectId) {
    const project = projectsRepo.get(req.projectId);
    if (!project) throw new Error('Project not found');
    if (!project.exportAssetId) throw new Error('Export the film first (export_film)');
    id = project.exportAssetId;
  }
  let video = assetsRepo.get(id ?? '');
  const under = req.projectId ? (video?.params as { soundtrackOf?: string } | undefined)?.soundtrackOf : undefined;
  if (under) video = assetsRepo.get(under) ?? video;
  if (!video || video.kind !== 'video') throw new Error('No video with that id');
  return video;
}

/** Each cue's sound and where it lands, or an error naming the cue that can't be used. */
export function placeCues(cues: SoundCue[], filmSec: number): PlacedCue[] {
  return cues.map((cue, i) => {
    const asset = assetsRepo.get(cue.assetId);
    if (!asset || asset.kind !== 'audio' || !asset.durationSec) throw new Error(`cues[${i}]: ${cue.assetId} is not an audio asset`);
    const peakAtSec = (asset.params as { peakAtSec?: number } | undefined)?.peakAtSec;
    if (cue.hitSec !== undefined && peakAtSec === undefined) throw new Error(`cues[${i}]: hitSec needs a sound made by generate_sound; use startSec`);
    const placed = cuePlacement(cue, { durationSec: asset.durationSec, peakAtSec: peakAtSec ?? 0 }, filmSec);
    if (!placed) throw new Error(`cues[${i}] starts after the video ends (${filmSec.toFixed(1)} s)`);
    return { file: assetDiskPath(asset), ...placed, gainDb: cue.gainDb, fadeInSec: cue.fadeInSec, fadeOutSec: cue.fadeOutSec };
  });
}

registerRunner('soundtrack', async (job, ctx) => {
  const req = SoundtrackSchema.parse(job.params);
  if (!(await hasFfmpeg())) throw new Error('ffmpeg is required for soundtracks but was not found on PATH');
  const video = soundtrackVideo(req);
  if (!video.durationSec) throw new Error("Could not read the video's length");
  const src = assetDiskPath(video);
  const dir = await workDir(job.id);
  try {
    const out = path.join(dir, 'film.mp4');
    ctx.setProgress(0.1, 'Mixing sound');
    await execFileAsync(
      'ffmpeg',
      soundtrackArgs({
        video: src,
        out,
        durationSec: video.durationSec,
        originalAudio: req.keepOriginalSound && (await hasAudioStream(src)),
        originalGainDb: req.originalGainDb,
        cues: placeCues(req.cues, video.durationSec),
      }),
    );
    if (ctx.isCanceled()) return;
    const projectId = req.projectId ?? video.projectId;
    const asset = await saveAsset({ kind: 'video', origin: 'export', ext: 'mp4', bytes: await fs.readFile(out), params: { ...req, soundtrackOf: video.id }, jobId: job.id, projectId, fps: video.fps });
    ctx.addOutput(asset.id);
    if (req.projectId) projectsRepo.update(req.projectId, { exportAssetId: asset.id });
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
