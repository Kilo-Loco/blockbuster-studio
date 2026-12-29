// LoRAs from chat, end to end: a real MCP client imports LoRAs, renders a clip without and with one, and puts
// them on a film shot. The renderer is dev/mock-comfy.ts with LTX-2.5 installed; what matters is the workflow
// the studio sends it, which is captured here.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

const TOKEN = 'bbs_lora-test-token-0123456789abcdefghijklmnopqrst';
let dataDir = '';
let files: http.Server;
let filesUrl = '';
let client: Client;
/** Every workflow the studio queued, as JSON. */
const sent: string[] = [];

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const res = (await client.callTool({ name, arguments: args })) as { content: any[]; isError?: boolean };
  const raw = res.content.find((c) => c.type === 'text')?.text ?? '';
  let data: any = raw;
  try {
    data = JSON.parse(raw);
  } catch {
    // an error message
  }
  return { isError: res.isError, data, raw };
};

const waitAll = async (jobIds: string[]) => {
  for (let i = 0; i < 20; i++) {
    const { data } = await call('wait_for_jobs', { jobIds, waitSec: 10 });
    if (data.allDone) return data;
  }
  throw new Error('jobs never finished');
};

const importLora = async (args: Record<string, unknown>) => {
  const started = await call('import_lora', args);
  expect(started.isError, started.raw).toBeFalsy();
  return { started: started.data, done: await waitAll([started.data.jobId]) };
};

beforeAll(async () => {
  const [serverPort, comfyPort] = [await getFreePort(), await getFreePort()];
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-loras-'));
  files = http.createServer((req, res) => {
    if (!req.url?.endsWith('.safetensors')) return void res.writeHead(404).end();
    res.writeHead(200, { 'Content-Length': '4096' }).end(Buffer.alloc(4096, 7));
  });
  await new Promise<void>((r) => files.listen(0, '127.0.0.1', r));
  filesUrl = `http://127.0.0.1:${(files.address() as net.AddressInfo).port}`;
  Object.assign(process.env, {
    DATA_DIR: dataDir,
    MODELS_DIR: path.join(dataDir, 'models'),
    STUDIO_PASSWORD: 'lora-test-password',
    STUDIO_AGENT_TOKEN: TOKEN,
    COMFY_URL: `http://127.0.0.1:${comfyPort}`,
    MOCK_COMFY_PORT: String(comfyPort),
    MOCK_COMFY_OUTPUT_DIR: path.join(dataDir, 'mock-comfy-output'),
    MOCK_DELAY_MS: '50',
    MOCK_LTX: '1',
    MOCK_LTX_LAYOUT: '1',
    PORT: String(serverPort),
    HOST: '127.0.0.1',
    COMFY_MOCK: '1',
    WEB_DIST: path.join(dataDir, 'nonexistent-web-dist'),
  });
  const { ComfyClient } = await import('./comfy/client');
  const queuePrompt = ComfyClient.prototype.queuePrompt;
  vi.spyOn(ComfyClient.prototype, 'queuePrompt').mockImplementation(function (this: InstanceType<typeof ComfyClient>, ...args) {
    sent.push(JSON.stringify(args[0]));
    return queuePrompt.apply(this, args);
  });
  await import('./dev/mock-comfy');
  await import('./index');
  const base = `http://127.0.0.1:${serverPort}`;
  process.env.LORA_TEST_BASE = base;
  for (let i = 0; i < 100; i++) {
    const up = await Promise.all([fetch(`${base}/api/health`), fetch(`http://127.0.0.1:${comfyPort}/system_stats`)]).then((r) => r.every((x) => x.ok)).catch(() => false);
    if (up) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  client = new Client({ name: 'lora-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } } }));
}, 30000);

afterAll(async () => {
  await client?.close();
  files?.close();
  vi.restoreAllMocks();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('LoRAs over MCP', () => {
  it('imports LoRAs and lists what each is for', async () => {
    expect((await call('list_loras')).data).toEqual([]);

    const unlabelled = await call('import_lora', { url: `${filesUrl}/dance.safetensors` });
    expect(unlabelled.isError).toBe(true);
    expect(unlabelled.raw).toContain('madeFor');

    const { done } = await importLora({ url: `${filesUrl}/Serpentine.safetensors`, madeFor: 'ltx2', kind: 'motion', triggerWord: 'srpntndance' });
    expect(done.failed).toBe(0);
    await importLora({ url: `${filesUrl}/wan.safetensors`, name: 'Wan push', madeFor: 'wan22' });
    await importLora({ url: `${filesUrl}/ink.safetensors`, name: 'Ink look', madeFor: 'zimage', triggerWord: 'inkstyle' });

    const list = (await call('list_loras')).data;
    expect(list).toHaveLength(3);
    // Named after its file when no name is given.
    expect(list.find((l: any) => l.name === 'Serpentine')).toMatchObject({ madeFor: 'LTX-2.5', use: 'clips', kind: 'motion', triggerWord: 'srpntndance', status: 'ready' });
    expect(list.find((l: any) => l.name === 'Ink look')).toMatchObject({ madeFor: 'Z-Image', use: 'frames' });
  }, 30000);

  it('reports a failed download, and refuses to render with that LoRA', async () => {
    const { done } = await importLora({ url: `${filesUrl}/missing.bin`, name: 'Broken', madeFor: 'ltx2' });
    expect(done.failed).toBe(1);
    const res = await call('generate_clip', { prompt: 'a dancer', loras: [{ lora: 'Broken' }] });
    expect(res.isError).toBe(true);
    expect(res.raw).toContain('failed to download');
  }, 30000);

  it('compares a clip without and with a LoRA: same seed and settings, only the LoRA differs', async () => {
    sent.length = 0;
    const res = await call('generate_clip', { prompt: 'srpntndance, a woman in a red gown on a rooftop', loras: [{ lora: 'serpentine', strength: 0.9 }], compare: true, durationSec: 4 });
    expect(res.isError, res.raw).toBeFalsy();
    expect(res.data).toMatchObject({ started: 2, videoModel: 'LTX-2.5', clips: [{ loras: 'none' }, { loras: 'Serpentine @ 0.9' }] });
    expect(res.data.warnings).toBeUndefined();
    const done = await waitAll(res.data.jobIds);
    expect(done.failed).toBe(0);
    for (const j of done.jobs) expect(j.outputAssetIds).toHaveLength(1);
    // The two are told apart by job title and by review caption.
    expect(done.jobs.map((j: any) => j.title.split(':')[0])).toEqual(['LTX-2.5', 'LTX-2.5 + Serpentine']);
    const captions = await Promise.all(done.jobs.map(async (j: any) => (await call('review_asset', { assetId: j.outputAssetIds[0], width: 160 })).raw));
    expect(captions[0]).toContain(`LTX-2.5, seed ${res.data.seed}, LoRAs: none`);
    expect(captions[1]).toContain('LoRAs: Serpentine @ 0.9');

    expect(sent).toHaveLength(2);
    const [without, withLora] = sent as [string, string];
    expect(without).not.toContain('Serpentine.safetensors');
    expect(withLora).toContain('Serpentine.safetensors');
    for (const wf of [without, withLora]) expect(wf).toContain(String(res.data.seed));
    // Everything but the LoRA loader (and what is wired through it) is identical.
    const settings = (wf: string) =>
      Object.values(JSON.parse(wf) as Record<string, { class_type: string; inputs: Record<string, unknown> }>)
        .map((n) => JSON.stringify([n.class_type, Object.entries(n.inputs).filter(([, v]) => !Array.isArray(v))]))
        .filter((n) => !n.includes('Serpentine.safetensors'))
        .sort();
    expect(settings(withLora)).toEqual(settings(without));
  }, 30000);

  it('finishes a 3D animation: keeps its length, starts on the finished first frame', async () => {
    const run = (args: string[]) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', ...args]);
    const video = path.join(dataDir, 'anim.mp4');
    const image = path.join(dataDir, 'first.png');
    run(['testsrc=size=640x360:rate=24:duration=2.75', '-pix_fmt', 'yuv420p', video]);
    run(['color=red:size=640x360', '-frames:v', '1', image]);
    const upload = async (file: string, type: string) => {
      const form = new FormData();
      form.append('file', new Blob([fs.readFileSync(file)], { type }), path.basename(file));
      const res = await fetch(`${process.env.LORA_TEST_BASE}/api/uploads`, { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: form });
      const body = (await res.json()) as any;
      return (Array.isArray(body) ? body[0] : body.asset ?? body.assets?.[0] ?? body).id as string;
    };
    const [anim, first] = [await upload(video, 'video/mp4'), await upload(image, 'image/png')];
    expect((await call('generate_clip', { prompt: 'x', playblastAssetId: anim })).raw).toContain('needs a startImageAssetId');

    sent.length = 0;
    const res = await call('generate_clip', { prompt: 'A man falls, hand-drawn anime', playblastAssetId: anim, startImageAssetId: first, quality: 'hd' });
    expect(res.isError, res.raw).toBeFalsy();
    expect((await waitAll(res.data.jobIds)).failed).toBe(0);
    const nodes = Object.values(JSON.parse(sent[0]!) as Record<string, { class_type: string; inputs: Record<string, unknown> }>);
    // 66 frames round up to 73, never down to 65; short 16:9 HD clips render at 1080p (half size first).
    expect(nodes.find((n) => n.class_type === 'EmptyLTXVLatentVideo')!.inputs).toMatchObject({ width: 960, height: 544, length: 73 });
    expect(sent[0]).toContain('layout-to-render');
  }, 30000);

  it('says what is wrong instead of rendering a clip that would ignore the LoRA', async () => {
    sent.length = 0;
    const err = async (args: Record<string, unknown>) => {
      const res = await call('generate_clip', { prompt: 'x', ...args });
      expect(res.isError).toBe(true);
      return res.raw;
    };
    expect(await err({ loras: [{ lora: 'Nope' }] })).toContain('Installed: ');
    expect(await err({ loras: [{ lora: 'Ink look' }] })).toContain('not video');
    expect(await err({ loras: [{ lora: 'Serpentine' }, { lora: 'Wan push' }] })).toContain('different video models');
    expect(await err({ loras: [{ lora: 'Serpentine' }], videoModel: 'wan' })).toContain('made for LTX-2.5');
    expect(await err({ loras: [{ lora: 'Serpentine' }], durationSec: 30 })).toContain('4-20 s');
    // HD past 10 s needs about 32 GB; the test GPU has less.
    expect(await err({ loras: [{ lora: 'Serpentine' }], durationSec: 15, quality: 'hd' })).toContain('4-10 s');
    expect(await err({ compare: true })).toContain('at least one LoRA');
    expect(await err({ endImageAssetId: 'x' })).toContain('startImageAssetId');
    expect(sent).toHaveLength(0);

    const noTrigger = await call('generate_clip', { prompt: 'a dancer', loras: [{ lora: 'Serpentine' }], durationSec: 4 });
    expect(noTrigger.data.warnings.join()).toContain('srpntndance');
    await waitAll(noTrigger.data.jobIds);
  }, 30000);

  it('puts LoRAs on a film shot, says which will be used, and renders with them', async () => {
    const made = await call('create_storyboard', {
      newProject: { name: 'Rooftop', aspect: '16:9' },
      plan: { scenes: [{ title: 'EXT. ROOFTOP - DAY', description: '', shots: [{ action: 'A woman dances.', shotSize: 'WS', cameraMove: 'static', durationSec: 4 }] }] },
    });
    const projectId = made.data.project.project.id;
    const shotId = made.data.project.scenes[0].shots[0].id;

    const set = await call('update_shot', { shotId, loras: [{ lora: 'Serpentine' }, { lora: 'Wan push' }, { lora: 'Ink look' }], videoModel: 'ltx_2_5' });
    expect(set.isError, set.raw).toBeFalsy();
    const use = Object.fromEntries(set.data.loraUse.map((u: any) => [u.name, u]));
    expect(use.Serpentine).toMatchObject({ usedFor: 'clip', strength: 1, note: expect.stringContaining('motionPrompt') });
    expect(use['Wan push']).toMatchObject({ usedFor: null, note: expect.stringContaining('Made for Wan 2.2') });
    expect(use['Ink look']).toMatchObject({ usedFor: 'frame', note: expect.stringContaining('keyframePrompt') });

    const fixed = await call('update_shot', { shotId, loras: [{ lora: 'Serpentine', strength: 0.8 }], motionPrompt: 'srpntndance, she whirls her silk gown' });
    expect(fixed.data.loraUse).toEqual([{ loraId: expect.any(String), name: 'Serpentine', strength: 0.8, usedFor: 'clip' }]);
    expect((await call('get_project', { projectId })).data.scenes[0].shots[0].loras).toHaveLength(1);

    await waitAll((await call('generate_frames', { projectId })).data.jobIds);
    sent.length = 0;
    expect((await waitAll((await call('animate_shots', { projectId })).data.jobIds)).failed).toBe(0);
    expect(sent.join()).toContain('Serpentine.safetensors');
    const clip = (await call('get_project', { projectId })).data.scenes[0].shots[0].videoAssetId;
    expect((await call('review_asset', { assetId: clip, width: 160 })).raw).not.toContain('LoRAs: none');

    const cleared = await call('update_shot', { shotId, loras: [] });
    expect(cleared.data.loras ?? []).toEqual([]);
    expect(cleared.data.loraUse).toBeUndefined();
  }, 40000);
});
