// The storyboard sheet: one page to look at before any video is rendered, with the cast, the locations and every
// shot's frame, numbered and captioned. It is for people (and agents) to read, unlike the Ingredients reference
// sheet (reference_sheet.ts), which is fed to the video model and must have no text. Each picture is one the
// studio already rendered and the text is drawn here, so it stays sharp and one bad frame can be redone alone.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assets as assetsRepo, characters as charactersRepo, locations as locationsRepo, projects as projectsRepo, scenes as scenesRepo, shots as shotsRepo } from '../db';
import { DATA_DIR } from '../config';
import { CAMERA_MOVE_BY_ID, SHOT_SIZE_BY_ID } from '../../shared/presets';
import type { AspectRatio, Asset, Character, ID, Shot } from '../../shared/types';
import { assetDiskPath, saveAsset } from './media';
import { sceneCastIds } from './reference_sheet';

const execFileAsync = promisify(execFile);

export const STORYBOARD_SHEET_WIDTH = 1600;
/** More than this and the captions are too small to read in one picture: ask for one scene at a time. */
export const STORYBOARD_SHEET_MAX_SHOTS = 24;

const MARGIN = 32;
const GAP = 20;
const REF_HEIGHT = 228; // a face, its turnaround and two locations fit on one row
const PAD = 12;
const ACTION_LINES = 4;

export interface SheetImage {
  path?: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface SheetText {
  text: string;
  x: number;
  y: number;
  size: number;
  color: string;
}
export interface StoryboardSheetLayout {
  width: number;
  height: number;
  boxes: { x: number; y: number; w: number; h: number }[];
  images: SheetImage[];
  texts: SheetText[];
}
export interface StoryboardSheetInput {
  title: string;
  subtitle?: string;
  aspect: AspectRatio;
  /** Cast and location pictures, in order; `wide` ones (turnarounds, locations) get a 16:9 panel. */
  references: { label: string; path?: string; wide: boolean }[];
  scenes: { title: string; shots: { heading: string; action: string; dialogue?: string; path?: string }[] }[];
}

const TEXT = '0xf2f2f2';
const MUTED = '0xa8adb8';

/** Breaks text into at most `maxLines` lines that fit `width` pixels, ending in "…" when it is cut. */
export function wrapText(text: string, width: number, size: number, maxLines: number): string[] {
  const max = Math.max(4, Math.floor(width / (size * 0.58)));
  const lines: string[] = [];
  let line = '';
  for (const raw of text.trim().split(/\s+/).filter(Boolean)) {
    const word = raw.length > max ? `${raw.slice(0, max - 1)}…` : raw;
    if (line && line.length + 1 + word.length > max) {
      lines.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  if (lines.length <= maxLines) return lines;
  const last = lines[maxLines - 1]!;
  return [...lines.slice(0, maxLines - 1), `${last.slice(0, max - 1).replace(/[\s.,;:]+$/, '')}…`];
}

/** Pure page geometry: title, one or more rows of references, then each scene's shots in a grid. */
export function layoutStoryboardSheet(input: StoryboardSheetInput): StoryboardSheetLayout {
  const width = STORYBOARD_SHEET_WIDTH;
  const inner = width - MARGIN * 2;
  const out: StoryboardSheetLayout = { width, height: 0, boxes: [], images: [], texts: [] };
  const write = (lines: string[], x: number, y: number, size: number, color: string) => {
    lines.forEach((text, i) => out.texts.push({ text, x, y: y + i * Math.round(size * 1.35), size, color }));
    return lines.length * Math.round(size * 1.35);
  };
  const picture = (p: string | undefined, x: number, y: number, w: number, h: number, missing: string) => {
    out.images.push({ path: p, x, y, w, h });
    if (!p) out.texts.push({ text: missing, x: x + PAD, y: y + Math.round(h / 2) - 10, size: 18, color: MUTED });
  };

  let y = MARGIN;
  y += write(wrapText(input.title, inner, 38, 1), MARGIN, y, 38, TEXT) + 4;
  if (input.subtitle) y += write(wrapText(input.subtitle, inner, 20, 2), MARGIN, y, 20, MUTED);
  y += GAP;

  if (input.references.length) {
    let x = MARGIN;
    const rowH = REF_HEIGHT + 40;
    for (const r of input.references) {
      const w = r.wide ? Math.round((REF_HEIGHT * 16) / 9) : REF_HEIGHT;
      if (x > MARGIN && x + w > width - MARGIN) {
        x = MARGIN;
        y += rowH + GAP;
      }
      out.boxes.push({ x, y, w, h: rowH });
      picture(r.path, x, y, w, REF_HEIGHT, 'No picture yet');
      write(wrapText(r.label, w - PAD * 2, 18, 1), x + PAD, y + REF_HEIGHT + 9, 18, TEXT);
      x += w + GAP;
    }
    y += rowH + GAP;
  }

  const [aw, ah] = input.aspect.split(':').map(Number) as [number, number];
  const columns = aw > ah ? 3 : aw === ah ? 4 : 5;
  const tileW = Math.floor((inner - GAP * (columns - 1)) / columns);
  const imageH = Math.round((tileW * ah) / aw);
  let number = 0;
  for (const scene of input.scenes) {
    if (!scene.shots.length) continue;
    y += 6;
    y += write(wrapText(scene.title, inner, 24, 1), MARGIN, y, 24, TEXT) + 10;
    for (let i = 0; i < scene.shots.length; i += columns) {
      const tiles = scene.shots.slice(i, i + columns).map((s) => ({
        shot: s,
        n: ++number,
        action: wrapText(s.action, tileW - PAD * 2, 18, ACTION_LINES),
        line: s.dialogue ? wrapText(`“${s.dialogue}”`, tileW - PAD * 2, 18, 2) : [],
      }));
      const captionH = Math.max(...tiles.map((t) => PAD * 2 + 27 + (t.action.length + t.line.length) * 24));
      tiles.forEach((t, col) => {
        const x = MARGIN + col * (tileW + GAP);
        out.boxes.push({ x, y, w: tileW, h: imageH + captionH });
        picture(t.shot.path, x, y, tileW, imageH, 'No frame yet');
        let ty = y + imageH + PAD;
        ty += write(wrapText(`${t.n}. ${t.shot.heading}`, tileW - PAD * 2, 18, 1), x + PAD, ty, 18, TEXT) + 3;
        ty += write(t.action, x + PAD, ty, 18, MUTED);
        write(t.line, x + PAD, ty, 18, TEXT);
      });
      y += imageH + captionH + GAP;
    }
  }
  out.height = Math.ceil((y + MARGIN - GAP) / 2) * 2;
  return out;
}

/** Draws the page with ffmpeg → JPEG bytes. */
export async function drawStoryboardSheet(layout: StoryboardSheetLayout): Promise<Buffer> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-board-'));
  try {
    const images = layout.images.filter((i): i is SheetImage & { path: string } => Boolean(i.path));
    const chain = [
      ...layout.boxes.map((b) => `drawbox=x=${b.x}:y=${b.y}:w=${b.w}:h=${b.h}:color=0x1d2027:t=fill`),
      ...layout.images.map((i) => `drawbox=x=${i.x}:y=${i.y}:w=${i.w}:h=${i.h}:color=0x0b0c0f:t=fill`),
    ];
    const graph = [`color=c=0x121419:s=${layout.width}x${layout.height},format=rgb24${chain.map((f) => `,${f}`).join('')}[b0]`];
    images.forEach((im, i) => {
      graph.push(`[${i}:v]scale=${im.w}:${im.h}:force_original_aspect_ratio=decrease[p${i}]`);
      graph.push(`[b${i}][p${i}]overlay=x=${im.x}+(${im.w}-overlay_w)/2:y=${im.y}+(${im.h}-overlay_h)/2[b${i + 1}]`);
    });
    // Each line is read from its own file with expansion off, so quotes, colons and % in a script are drawn as typed.
    const texts = await Promise.all(
      layout.texts.map(async (t, i) => {
        await fs.writeFile(path.join(dir, `t${i}.txt`), t.text);
        return `drawtext=font='DejaVu Sans':textfile=t${i}.txt:expansion=none:x=${t.x}:y=${t.y + t.size}-ascent:fontsize=${t.size}:fontcolor=${t.color}`;
      }),
    );
    graph.push(`[b${images.length}]${texts.join(',') || 'null'}[out]`);
    await execFileAsync('ffmpeg', ['-y', '-loglevel', 'error', ...images.flatMap((i) => ['-i', i.path]), '-filter_complex', graph.join(';'), '-map', '[out]', '-frames:v', '1', '-q:v', '4', 'sheet.jpg'], { cwd: dir });
    return await fs.readFile(path.join(dir, 'sheet.jpg'));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function picturePath(id: ID | undefined): string | undefined {
  const a = id ? assetsRepo.get(id) : undefined;
  if (!a) return undefined;
  if (a.kind === 'image') return assetDiskPath(a);
  return a.thumb ? path.join(DATA_DIR, 'media', a.thumb) : undefined;
}

function shotHeading(s: Shot): string {
  return `${SHOT_SIZE_BY_ID[s.shotSize]?.label ?? s.shotSize} · ${CAMERA_MOVE_BY_ID[s.cameraMove]?.label ?? s.cameraMove} · ${s.durationSec} s`;
}

/** Builds and saves the sheet for a film, or for one of its scenes. Runs straight away rather than as a job:
 *  it takes about a second and must not wait behind renders. */
export async function buildStoryboardSheet(projectId: ID, sceneId?: ID): Promise<{ asset: Asset; shots: number; missingFrames: number[] }> {
  const bad = (message: string, status = 400) => Object.assign(new Error(message), { status });
  const project = projectsRepo.get(projectId);
  if (!project) throw bad('not found', 404);
  const scenes = scenesRepo
    .listByProject(projectId)
    .filter((s) => !sceneId || s.id === sceneId)
    .map((scene) => ({ scene, shots: shotsRepo.listByScene(scene.id) }));
  if (sceneId && !scenes.length) throw bad('That scene is not in this project');
  const shots = scenes.flatMap((s) => s.shots);
  if (!shots.length) throw bad('There are no shots to put on a sheet yet');
  if (shots.length > STORYBOARD_SHEET_MAX_SHOTS) throw bad(`${shots.length} shots are too many for one readable sheet (at most ${STORYBOARD_SHEET_MAX_SHOTS}); pass a sceneId to make one per scene`);

  const cast = [...new Set(scenes.flatMap((s) => sceneCastIds(s.scene, s.shots)))].map((id) => charactersRepo.get(id)).filter((c): c is Character => Boolean(c));
  const locations = [...new Set(scenes.map((s) => s.scene.locationId))].map((id) => (id ? locationsRepo.get(id) : undefined)).filter((l) => l !== undefined);
  const references: StoryboardSheetInput['references'] = [];
  for (const c of cast) {
    const [face, turnaround] = [picturePath(c.sheetAssets?.face), picturePath(c.sheetAssets?.turnaround)];
    if (face || !turnaround) references.push({ label: c.name, path: face ?? picturePath(c.referenceAssetIds[0]), wide: false });
    if (turnaround) references.push({ label: face ? `${c.name}, all sides` : c.name, path: turnaround, wide: true });
  }
  for (const l of locations) references.push({ label: l.name, path: picturePath(l.establishingAssetId), wide: true });

  const frame = (s: Shot) => picturePath(s.keyframeAssetId) ?? picturePath(s.videoAssetId);
  const bytes = await drawStoryboardSheet(
    layoutStoryboardSheet({
      title: project.name,
      subtitle: project.logline,
      aspect: project.aspect,
      references,
      scenes: scenes.map((s) => ({ title: s.scene.title, shots: s.shots.map((shot) => ({ heading: shotHeading(shot), action: shot.action, dialogue: shot.dialogue, path: frame(shot) })) })),
    }),
  );
  const asset = await saveAsset({ kind: 'image', origin: 'generated', ext: 'jpg', bytes, prompt: `Storyboard sheet: ${project.name}`, params: { projectId, sceneId }, projectId });
  return { asset, shots: shots.length, missingFrames: shots.flatMap((s, i) => (frame(s) ? [] : [i + 1])) };
}
