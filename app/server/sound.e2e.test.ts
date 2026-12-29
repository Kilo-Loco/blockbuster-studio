// Sound effects and soundtracks end to end: the real server against dev/mock-comfy.ts (in-process, free
// ports), driven the way an agent does, through /mcp. The mixes are measured with ffmpeg.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const TOKEN = 'sound-test-token-0123456789abcdef-0123456789';
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

let base = '';
let dataDir = '';
let client: Client;
const headers = { Authorization: `Bearer ${TOKEN}` };

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { type: string; text?: string }[] };
  return { isError: Boolean(res.isError), content: res.content, text: res.content.map((c) => c.text ?? '').join('\n') };
};

/** Runs a long tool and returns its finished jobs' output assets. */
async function outputs(name: string, args: Record<string, unknown>): Promise<any[]> {
  const started = await call(name, args);
  expect(started.isError, started.text).toBe(false);
  const { jobIds } = JSON.parse(started.text);
  for (let i = 0; i < 20; i++) {
    const report = JSON.parse((await call('wait_for_jobs', { jobIds, waitSec: 10 })).text);
    if (!report.allDone) continue;
    expect(report.failed, JSON.stringify(report.jobs)).toBe(0);
    return Promise.all(report.jobs.flatMap((j: any) => j.outputAssetIds).map((id: string) => fetch(`${base}/api/assets/${id}`, { headers }).then((r) => r.json())));
  }
  throw new Error('job never finished');
}

const mediaFile = (asset: { file: string }) => path.join(dataDir, 'media', asset.file);

/** Loudness (mean dB) of part of a file's sound. */
function meanDb(file: string, from: number, sec: number): number {
  const { stderr } = spawnSync('ffmpeg', ['-hide_banner', '-ss', String(from), '-t', String(sec), '-i', file, '-af', 'volumedetect', '-vn', '-f', 'null', '-'], { encoding: 'utf8' });
  return Number(/mean_volume: (-?[\d.]+)/.exec(stderr)![1]);
}

/** A hash of the picture alone, to prove it wasn't re-encoded. */
const pictureHash = (file: string) => execFileSync('ffmpeg', ['-loglevel', 'error', '-i', file, '-map', '0:v', '-c', 'copy', '-f', 'md5', '-'], { encoding: 'utf8' }).trim();

async function uploadFilm(): Promise<any> {
  const file = path.join(dataDir, 'film.mp4');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x176:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=880', '-t', '6', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file]);
  const form = new FormData();
  form.append('file', new Blob([fs.readFileSync(file)], { type: 'video/mp4' }), 'film.mp4');
  return (await fetch(`${base}/api/uploads`, { method: 'POST', headers, body: form })).json();
}

beforeAll(async () => {
  const [serverPort, comfyPort] = [await getFreePort(), await getFreePort()];
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-sound-'));
  Object.assign(process.env, {
    DATA_DIR: dataDir,
    STUDIO_PASSWORD: 'sound-test-password',
    STUDIO_AGENT_TOKEN: TOKEN,
    COMFY_URL: `http://127.0.0.1:${comfyPort}`,
    MOCK_COMFY_PORT: String(comfyPort),
    MOCK_COMFY_OUTPUT_DIR: path.join(dataDir, 'mock-comfy-output'),
    MOCK_DELAY_MS: '40',
    MOCK_SOUND: '1',
    COMFY_MOCK: '1',
    PORT: String(serverPort),
    HOST: '127.0.0.1',
    WEB_DIST: path.join(dataDir, 'nonexistent-web-dist'),
  });
  base = `http://127.0.0.1:${serverPort}`;
  await import('./dev/mock-comfy');
  await import('./index');
  for (let i = 0; i < 100 && !(await fetch(`${base}/api/health`).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 100));
  client = new Client({ name: 'sound-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
}, 30000);

afterAll(async () => {
  await client?.close();
});

describe.skipIf(!hasFfmpeg)('uploading a finished film', () => {
  const uploadOf = async (name: string, ffmpegArgs: string[]) => {
    const file = path.join(dataDir, name);
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...ffmpegArgs, file]);
    const form = new FormData();
    form.append('file', new Blob([fs.readFileSync(file)], { type: 'video/mp4' }), name);
    return { file, asset: await (await fetch(`${base}/api/uploads`, { method: 'POST', headers, body: form })).json() as any };
  };

  it('keeps a film that already plays everywhere whole and untouched', async () => {
    const { file, asset } = await uploadOf('long.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=320x176:rate=24', '-t', '45', '-pix_fmt', 'yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast']);
    expect(asset.durationSec).toBeCloseTo(45, 1);
    expect(pictureHash(mediaFile(asset))).toBe(pictureHash(file));
  });

  it('keeps music for a soundtrack whole and in stereo, and a voice clip short and mono', async () => {
    const song = path.join(dataDir, 'song.mp3');
    execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '40', '-ac', '2', song]);
    const upload = async (fields: Record<string, string>) => {
      const form = new FormData();
      form.append('file', new Blob([fs.readFileSync(song)], { type: 'audio/mpeg' }), 'song.mp3');
      for (const [k, v] of Object.entries(fields)) form.append(k, v);
      const asset = (await (await fetch(`${base}/api/uploads`, { method: 'POST', headers, body: form })).json()) as any;
      const format = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=sample_rate,channels', '-of', 'csv=p=0', mediaFile(asset)], { encoding: 'utf8' }).trim();
      return { durationSec: asset.durationSec, format };
    };
    const [music, voice] = [await upload({ use: 'soundtrack' }), await upload({})];
    expect(music.durationSec).toBeCloseTo(40, 0);
    expect(music.format).toBe('48000,2');
    expect(voice.durationSec).toBeCloseTo(30, 0);
    expect(voice.format).toBe('24000,1');
  });

  it('still converts a video that would not play everywhere', async () => {
    const { asset } = await uploadOf('fast.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=60', '-t', '125', '-pix_fmt', 'yuv444p', '-c:v', 'libx264', '-preset', 'ultrafast']);
    expect(asset.durationSec).toBeCloseTo(120, 0);
    expect(asset.fps).toBe(30);
  });
});

describe.skipIf(!hasFfmpeg)('sound effects', () => {
  let bed: any;

  it('makes takes of a sound, trimmed, at one level, each on its own seed', async () => {
    const takes = await outputs('generate_sound', { prompt: 'wind rushing past', durationSec: 4, count: 2, seed: 5 });
    expect(takes).toHaveLength(2);
    expect(takes.map((t) => t.params.seed)).toEqual([5, 6]);
    bed = takes[0];
    expect(bed).toMatchObject({ kind: 'audio', engine: 'sound', prompt: 'wind rushing past' });
    expect(bed.durationSec).toBeGreaterThan(3.4); // the mock's half second of lead-in silence is gone
    expect(bed.durationSec).toBeLessThan(3.6);
    expect(typeof bed.params.peakAtSec).toBe('number');
  });

  it('shows a sound as a waveform an agent can look at', async () => {
    const res = await call('review_asset', { assetId: bed.id });
    expect(res.isError, res.text).toBe(false);
    expect(res.content[0]!.type).toBe('image');
    expect(res.text).toContain('loudest at');
  });

  it('explains how to install the models when they are missing', async () => {
    process.env.MOCK_SOUND = '0';
    try {
      const res = await call('generate_sound', { prompt: 'a door', durationSec: 2 });
      expect(res.isError).toBe(true);
      expect(res.text).toContain('DOWNLOAD_SOUND_MODELS');
    } finally {
      process.env.MOCK_SOUND = '1';
    }
  });

  it('replaces the sound of a video with timed cues and leaves the picture alone', async () => {
    const film = await uploadFilm();
    const [out] = await outputs('add_soundtrack', { videoAssetId: film.id, keepOriginalSound: false, cues: [{ assetId: bed.id, startSec: 3, durationSec: 1 }] });
    expect(out).toMatchObject({ kind: 'video', origin: 'export', width: 320, height: 176, fps: 24 });
    expect(Math.abs(out.durationSec - film.durationSec)).toBeLessThan(0.05);
    expect(pictureHash(mediaFile(out))).toBe(pictureHash(mediaFile(film)));
    expect(meanDb(mediaFile(out), 1, 1)).toBeLessThan(-80); // its own tone is gone
    expect(meanDb(mediaFile(out), 3.2, 0.6)).toBeGreaterThan(-20); // the cue is where it was put
    expect(meanDb(mediaFile(out), 4.5, 1)).toBeLessThan(-80); // and stops on time
  });

  it("keeps the video's own sound by default", async () => {
    const film = await uploadFilm();
    const [out] = await outputs('add_soundtrack', { videoAssetId: film.id, cues: [{ assetId: bed.id, startSec: 3, gainDb: -20 }] });
    expect(meanDb(mediaFile(out), 1, 1)).toBeGreaterThan(-40);
  });

  it("re-scores a project's exported film from the original instead of stacking", async () => {
    const film = await uploadFilm();
    const { projects } = await import('./db');
    const project = await fetch(`${base}/api/projects`, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Test film' }) }).then((r) => r.json());
    const early = await call('add_soundtrack', { projectId: project.id, cues: [{ assetId: bed.id }] });
    expect(early.isError).toBe(true);
    expect(early.text).toContain('Export the film first');
    projects.update(project.id, { exportAssetId: film.id });
    for (const startSec of [0, 4]) {
      const [out] = await outputs('add_soundtrack', { projectId: project.id, keepOriginalSound: false, cues: [{ assetId: bed.id, startSec, durationSec: 1 }] });
      expect(out.params.soundtrackOf).toBe(film.id);
      expect(projects.get(project.id)!.exportAssetId).toBe(out.id);
      expect(meanDb(mediaFile(out), startSec + 0.2, 0.6)).toBeGreaterThan(-20);
      expect(meanDb(mediaFile(out), startSec ? 0.2 : 4.2, 0.6)).toBeLessThan(-80);
    }
  });

  it('refuses cues it cannot place, before queueing', async () => {
    const film = await uploadFilm();
    for (const [args, message] of [
      [{ videoAssetId: film.id, cues: [{ assetId: 'nope' }] }, 'not an audio asset'],
      [{ videoAssetId: film.id, cues: [{ assetId: bed.id, startSec: 60 }] }, 'after the video ends'],
      [{ videoAssetId: film.id, cues: [{ assetId: bed.id, startSec: 1, hitSec: 1 }] }, 'startSec or hitSec'],
      [{ cues: [{ assetId: bed.id }] }, 'videoAssetId or projectId'],
      [{ videoAssetId: bed.id, cues: [{ assetId: bed.id }] }, 'No video with that id'],
    ] as const) {
      const res = await call('add_soundtrack', args as Record<string, unknown>);
      expect(res.isError).toBe(true);
      expect(res.text).toContain(message);
    }
  });
});
