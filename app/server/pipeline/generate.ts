// The 'generate' job type: the Studio composer's free-form request across all engines.
// See docs/API.md "Engine semantics for POST /api/generate".
import type { Job, GenerateRequest } from '../../shared/types';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { VideoModel } from './video_backend';
import { registerRunner, type RunnerContext } from './queue';
import { assets as assetsRepo } from '../db';
import {
  H3_FPS,
  LTX_FPS,
  LTX_INGREDIENTS_NEGATIVE,
  buildLtxIc,
  buildMiniMaxH3Ref,
  buildQwenEdit,
  buildMingImage,
  MING_MAX_IMAGES,
  buildWanAnimate2,
  buildWanFunControl,
  buildWanVace,
  buildZImage,
  h3FramesForDuration,
  type LoraFile,
} from '../comfy/workflows';
import { gridSize } from './video_backend';
import { formatH3RefPrompt } from './h3_prompt';
import { formatLtxPrompt } from './ltx_prompt';
import { prepareLtxIcRender } from './ltx_ic_render';
import { clampDuration, refVideoHdFit } from '../../shared/presets';
import { CAMERA_MOVE_BY_ID, IMAGE_SIZES, VIDEO_SIZES, WAN_FPS, WAN_NEGATIVE, framesForDuration } from '../../shared/presets';
import { ltxClipSeconds, pickVideoModel, renderClip, type ClipRequest, type ClipResult } from './video_backend';
import {
  assetDiskPath,
  compositeReferenceImages,
  fitImageToFrame,
  prepareControlVideo,
  prepareReferenceVideo,
  resampleVideo,
  resolveSeed,
  saveComfyOutput,
  toLoraFiles,
  uploadAssetToComfy,
} from './media';
import { computeFileAvailability, isEngineAvailable } from '../system';

/** Longest part of a recording Perform uses, in seconds. */
const PERFORM_MAX_SEC = 30;

const execFileAsync = promisify(execFile);

function requireAsset(id: string) {
  const asset = assetsRepo.get(id);
  if (!asset) throw new Error(`Input asset ${id} not found`);
  return asset;
}

async function uploadInputs(ctx: RunnerContext, ids: string[] | undefined): Promise<string[]> {
  const list = ids ?? [];
  const names: string[] = [];
  for (const id of list) names.push(await uploadAssetToComfy(ctx.comfy, requireAsset(id)));
  return names;
}

function clipRequest(req: GenerateRequest, prompt: string, seed: number, loras: LoraFile[], startImage?: string, endImage?: string, audioFile?: string): ClipRequest {
  return {
    prompt,
    negativePrompt: req.negativePrompt || WAN_NEGATIVE,
    aspect: req.aspect,
    quality: req.quality ?? 'fast',
    durationSec: req.durationSec ?? 5,
    seed,
    startImage,
    endImage,
    loras,
    audioFile,
  };
}

/** wan_i2v + audioAssetId on LTX-2.5: the audio asset padded/trimmed to the clip length as a 48 kHz stereo WAV in
 *  ComfyUI's input folder (same shape as the dialogue-line path in shot_video.ts, minus the room filter).
 *  `clipSec` overrides the derived clip length (e.g. the ltx_ic render plan's actual length). */
async function soundtrackForClip(ctx: RunnerContext, req: GenerateRequest, model: VideoModel, clipSec?: number): Promise<string | undefined> {
  if (!req.audioAssetId) return undefined;
  if (model !== 'ltx_2_5') throw Object.assign(new Error('audioAssetId needs the LTX-2.5 video model'), { status: 400 });
  const asset = assetsRepo.get(req.audioAssetId);
  if (!asset || asset.kind !== 'audio') throw Object.assign(new Error('audioAssetId must be an audio asset'), { status: 400 });
  const sec = clipSec ?? (await ltxClipSeconds(ctx.comfy, req.durationSec ?? 5, req.quality ?? 'fast'));
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-track-'));
  const out = path.join(dir, 'track.wav');
  try {
    await execFileAsync('ffmpeg', ['-y', '-loglevel', 'error', '-i', assetDiskPath(asset), '-af', `apad=whole_dur=${sec},atrim=0:${sec}`, '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', out]);
    return await ctx.comfy.uploadImage(await fs.readFile(out), `track_${asset.id}.wav`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function saveClip(ctx: RunnerContext, job: Job, req: GenerateRequest, clip: ClipResult, prompt: string, engine: 'wan_i2v' | 'wan_t2v', seed: number) {
  for (const file of clip.files) {
    const asset = await saveComfyOutput(ctx.comfy, file, {
      origin: 'generated',
      prompt,
      engine,
      params: { ...req, seed, videoModel: clip.model },
      jobId: job.id,
      projectId: req.projectId,
      shotId: req.shotId,
      fps: clip.fps,
    });
    ctx.addOutput(asset.id);
  }
}

export function registerGenerateRunner() {
  registerRunner('generate', async (job: Job, ctx: RunnerContext) => {
    const req = job.params as unknown as GenerateRequest;
    const count = Math.max(1, Math.min(4, req.count ?? 1));
    const loras = toLoraFiles(req.loras);

    switch (req.engine) {
      case 'zimage': {
        const size = IMAGE_SIZES[req.aspect];
        const seed = resolveSeed(req.seed);
        const workflow = buildZImage({ prompt: req.prompt, width: size.width, height: size.height, seed, batch: count, loras });
        const promptId = await ctx.comfy.queuePrompt(workflow);
        await ctx.comfy.waitFor(promptId, workflow, (frac) => ctx.setProgress(frac, 'Rendering'));
        const outputs = await ctx.comfy.getOutputs(promptId);
        for (const file of outputs) {
          const asset = await saveComfyOutput(ctx.comfy, file, {
            origin: 'generated',
            prompt: req.prompt,
            engine: 'zimage',
            params: { ...req, seed },
            jobId: job.id,
            projectId: req.projectId,
            shotId: req.shotId,
          });
          ctx.addOutput(asset.id);
        }
        break;
      }
      case 'qwen_edit': {
        const images = await uploadInputs(ctx, req.inputAssetIds);
        if (images.length < 1 || images.length > 3) throw new Error('qwen_edit needs 1-3 input images');
        for (let i = 0; i < count; i++) {
          const seed = req.seed !== undefined ? req.seed + i : resolveSeed();
          const workflow = buildQwenEdit({ images, prompt: req.prompt, seed, loras });
          const promptId = await ctx.comfy.queuePrompt(workflow);
          await ctx.comfy.waitFor(promptId, workflow, (frac) => ctx.setProgress((i + frac) / count, `Editing ${i + 1}/${count}`));
          const outputs = await ctx.comfy.getOutputs(promptId);
          for (const file of outputs) {
            const asset = await saveComfyOutput(ctx.comfy, file, {
              origin: 'generated',
              prompt: req.prompt,
              engine: 'qwen_edit',
              params: { ...req, seed },
              jobId: job.id,
              projectId: req.projectId,
              shotId: req.shotId,
            });
            ctx.addOutput(asset.id);
          }
          if (ctx.isCanceled()) return;
        }
        break;
      }
      case 'ming_image': {
        if (loras.length) throw new Error('ming_image does not support LoRAs');
        const inputs = (req.inputAssetIds ?? []).map(requireAsset);
        if (inputs.length > MING_MAX_IMAGES) throw new Error(`ming_image takes at most ${MING_MAX_IMAGES} input images`);
        const size = IMAGE_SIZES[req.aspect];
        // The model stretches every reference to the first one's size: pad them all to the output size so nobody is distorted.
        const images: string[] = [];
        for (const a of inputs) images.push(await ctx.comfy.uploadImage(await fitImageToFrame(assetDiskPath(a), size.width, size.height, 'pad'), `ming_${a.id}_${size.width}x${size.height}.png`));
        for (let i = 0; i < count; i++) {
          const seed = req.seed !== undefined ? req.seed + i : resolveSeed();
          const workflow = buildMingImage({ images, prompt: req.prompt, width: size.width, height: size.height, seed });
          const promptId = await ctx.comfy.queuePrompt(workflow);
          await ctx.comfy.waitFor(promptId, workflow, (frac) => ctx.setProgress((i + frac) / count, `Rendering ${i + 1}/${count}`));
          for (const file of await ctx.comfy.getOutputs(promptId)) {
            const asset = await saveComfyOutput(ctx.comfy, file, {
              origin: 'generated',
              prompt: req.prompt,
              engine: 'ming_image',
              params: { ...req, seed },
              jobId: job.id,
              projectId: req.projectId,
              shotId: req.shotId,
            });
            ctx.addOutput(asset.id);
          }
          if (ctx.isCanceled()) return;
        }
        break;
      }
      case 'qwen_angle': {
        if (!req.angle) throw new Error('qwen_angle requires an angle');
        const images = await uploadInputs(ctx, req.inputAssetIds?.slice(0, 1));
        if (images.length !== 1) throw new Error('qwen_angle needs exactly 1 input image');
        const { anglePrompt } = await import('../../shared/camera');
        const prompt = req.prompt ? `${anglePrompt(req.angle)} ${req.prompt}` : anglePrompt(req.angle);
        for (let i = 0; i < count; i++) {
          const seed = req.seed !== undefined ? req.seed + i : resolveSeed();
          const workflow = buildQwenEdit({ images, prompt, seed, angles: true, loras });
          const promptId = await ctx.comfy.queuePrompt(workflow);
          await ctx.comfy.waitFor(promptId, workflow, (frac) => ctx.setProgress((i + frac) / count, `Rendering angle ${i + 1}/${count}`));
          const outputs = await ctx.comfy.getOutputs(promptId);
          for (const file of outputs) {
            const asset = await saveComfyOutput(ctx.comfy, file, {
              origin: 'generated',
              prompt,
              engine: 'qwen_angle',
              params: { ...req, seed },
              jobId: job.id,
              projectId: req.projectId,
              shotId: req.shotId,
            });
            ctx.addOutput(asset.id);
          }
          if (ctx.isCanceled()) return;
        }
        break;
      }
      case 'wan_i2v': {
        const movePhrase = CAMERA_MOVE_BY_ID[req.cameraMove ?? 'static']?.phrase ?? '';
        const prompt = [req.prompt, movePhrase].filter(Boolean).join(' ');
        // A second input is the clip's last frame (first/last-frame mode).
        const images = await uploadInputs(ctx, req.inputAssetIds?.slice(0, 2));
        if (images.length < 1) throw new Error('wan_i2v needs a start image (and optionally an end image)');
        const model = await pickVideoModel(ctx.comfy, { loras, textOnly: false, prefer: req.videoModel });
        if (!model) throw new Error('No video model is installed on this pod');
        const audioFile = await soundtrackForClip(ctx, req, model);
        const videoCount = Math.max(1, Math.min(2, count));
        for (let i = 0; i < videoCount; i++) {
          const seed = req.seed !== undefined ? req.seed + i : resolveSeed();
          const clip = await renderClip(ctx.comfy, model, clipRequest(req, prompt, seed, loras, images[0], images[1], audioFile), (frac) =>
            ctx.setProgress((i + frac) / videoCount, `Animating ${i + 1}/${videoCount}`),
          );
          await saveClip(ctx, job, req, clip, prompt, 'wan_i2v', seed);
          if (ctx.isCanceled()) return;
        }
        break;
      }
      case 'wan_control': {
        // Control video (depth / edges / a 3D blockout / any footage) + optional reference image → that motion, rendered.
        const control = req.controlVideoAssetId ? requireAsset(req.controlVideoAssetId) : undefined;
        if (!control || control.kind !== 'video') throw Object.assign(new Error('wan_control needs a control video (controlVideoAssetId)'), { status: 400 });
        const refId = req.inputAssetIds?.[0];
        const ref = refId ? requireAsset(refId) : undefined;
        const size = VIDEO_SIZES[req.quality ?? 'fast'][req.aspect];
        const length = framesForDuration(Math.min(req.durationSec ?? 5, Math.max(1, control.durationSec ?? 5)));
        const controlName = await ctx.comfy.uploadImage(
          await prepareControlVideo(assetDiskPath(control), { fps: WAN_FPS, width: size.width, height: size.height, frames: length }),
          `${control.id}_control.mp4`,
        );
        const refName = ref ? await ctx.comfy.uploadImage(await fitImageToFrame(assetDiskPath(ref), size.width, size.height, 'crop'), `${ref.id}_ref.png`) : undefined;
        const videoCount = Math.max(1, Math.min(2, count));
        for (let i = 0; i < videoCount; i++) {
          const seed = req.seed !== undefined ? req.seed + i : resolveSeed();
          const workflow = buildWanFunControl({
            prompt: req.prompt,
            negativePrompt: req.negativePrompt || WAN_NEGATIVE,
            width: size.width,
            height: size.height,
            length,
            fps: WAN_FPS,
            seed,
            loras: loras.filter((l) => (l.family ?? 'wan22') === 'wan22'),
            controlVideo: controlName,
            refImage: refName,
            preprocess: req.controlPreprocess ?? 'canny',
          });
          const promptId = await ctx.comfy.queuePrompt(workflow);
          await ctx.comfy.waitFor(promptId, workflow, (frac) => ctx.setProgress((i + frac) / videoCount, `Rendering ${i + 1}/${videoCount}`));
          for (const file of await ctx.comfy.getOutputs(promptId)) {
            const asset = await saveComfyOutput(ctx.comfy, file, {
              origin: 'generated',
              prompt: req.prompt,
              engine: 'wan_control',
              params: { ...req, seed, videoModel: 'wan' },
              jobId: job.id,
              projectId: req.projectId,
              shotId: req.shotId,
              fps: WAN_FPS,
            });
            ctx.addOutput(asset.id);
          }
          if (ctx.isCanceled()) return;
        }
        break;
      }
      case 'wan_vace': {
        // Control video (e.g. a Blender previs) + 1..4 reference sheets, composited into one image → that
        // motion, keeping every sheet's identity (Wan 2.2 VACE-Fun).
        const control = req.controlVideoAssetId ? requireAsset(req.controlVideoAssetId) : undefined;
        if (!control || control.kind !== 'video') throw Object.assign(new Error('wan_vace needs a control video (controlVideoAssetId)'), { status: 400 });
        const refAssets = (req.referenceAssetIds ?? []).slice(0, 4).map((id) => requireAsset(id));
        const size = VIDEO_SIZES[req.quality ?? 'fast'][req.aspect];
        const length = framesForDuration(Math.min(req.durationSec ?? 5, Math.max(1, control.durationSec ?? 5)));
        const controlName = await ctx.comfy.uploadImage(
          await prepareControlVideo(assetDiskPath(control), { fps: WAN_FPS, width: size.width, height: size.height, frames: length }),
          `${control.id}_control.mp4`,
        );
        const refName = refAssets.length
          ? await ctx.comfy.uploadImage(
              await compositeReferenceImages(refAssets.map((a) => assetDiskPath(a)), size.width, size.height),
              `${control.id}_vace_ref.png`,
            )
          : undefined;
        const videoCount = Math.max(1, Math.min(2, count));
        for (let i = 0; i < videoCount; i++) {
          const seed = req.seed !== undefined ? req.seed + i : resolveSeed();
          const workflow = buildWanVace({
            prompt: req.prompt,
            negativePrompt: req.negativePrompt || WAN_NEGATIVE,
            width: size.width,
            height: size.height,
            length,
            fps: WAN_FPS,
            seed,
            loras: loras.filter((l) => (l.family ?? 'wan22') === 'wan22'),
            controlVideo: controlName,
            refImage: refName,
            preprocess: req.controlPreprocess ?? 'canny',
          });
          const promptId = await ctx.comfy.queuePrompt(workflow);
          await ctx.comfy.waitFor(promptId, workflow, (frac) => ctx.setProgress((i + frac) / videoCount, `Rendering ${i + 1}/${videoCount}`));
          for (const file of await ctx.comfy.getOutputs(promptId)) {
            const asset = await saveComfyOutput(ctx.comfy, file, {
              origin: 'generated',
              prompt: req.prompt,
              engine: 'wan_vace',
              params: { ...req, seed, videoModel: 'wan' },
              jobId: job.id,
              projectId: req.projectId,
              shotId: req.shotId,
              fps: WAN_FPS,
            });
            ctx.addOutput(asset.id);
          }
          if (ctx.isCanceled()) return;
        }
        break;
      }
      case 'ltx_ic': {
        // Control video (e.g. a Blender previs) and/or a reference sheet (Ingredients IC-LoRA) → that
        // motion, rendered with sound (LTX-2.5 IC-LoRA union control / Ingredients). At least one is required.
        const control = req.controlVideoAssetId ? requireAsset(req.controlVideoAssetId) : undefined;
        if (req.controlVideoAssetId && control?.kind !== 'video') throw Object.assign(new Error('ltx_ic controlVideoAssetId must be a video asset'), { status: 400 });
        const sheetAsset = req.referenceSheetAssetId ? requireAsset(req.referenceSheetAssetId) : undefined;
        if (req.referenceSheetAssetId && sheetAsset?.kind !== 'image') throw Object.assign(new Error('ltx_ic referenceSheetAssetId must be an image asset'), { status: 400 });
        if (!control && !sheetAsset) throw Object.assign(new Error('ltx_ic needs a control video (controlVideoAssetId) or a reference sheet (referenceSheetAssetId)'), { status: 400 });
        const ref = req.referenceAssetIds?.[0] ? requireAsset(req.referenceAssetIds[0]) : undefined;
        const quality = req.quality ?? 'fast';
        const layout = req.controlMode === 'layout';
        if (layout && (!control || !ref)) throw Object.assign(new Error('controlMode "layout" needs the 3D animation (controlVideoAssetId) and a finished-looking first frame (referenceAssetIds)'), { status: 400 });
        if (layout && !(await computeFileAvailability(ctx.comfy)).ltx_layout) throw Object.assign(new Error('Playblast-to-film is not installed on this pod: set DOWNLOAD_LTX_LAYOUT_MODELS=true (gated, accept its terms on Hugging Face first)'), { status: 400 });
        const plan = await prepareLtxIcRender({
          comfy: ctx.comfy,
          layout,
          aspect: req.aspect,
          quality,
          durationSec: req.durationSec ?? 5,
          control: control ? { asset: control, preprocess: req.controlPreprocess ?? 'canny' } : undefined,
          refImage: ref,
          sheet: sheetAsset,
          keyframes: req.keyframes?.length ? req.keyframes.map((kf) => ({ asset: requireAsset(kf.assetId), timeSec: kf.timeSec, strength: kf.strength })) : undefined,
        });
        const { width, height, length, twoStage, controlVideo: controlName, refImage: refName, referenceSheetVideo: sheetName, keyframes } = plan;
        // Optional fixed soundtrack (audioAssetId), as for wan_i2v on LTX-2.5: the Ingredients graph then
        // animates to it instead of inventing sound.
        const icAudioFile = await soundtrackForClip(ctx, req, 'ltx_2_5', length / LTX_FPS);
        const videoCount = Math.max(1, Math.min(2, count));
        for (let i = 0; i < videoCount; i++) {
          const seed = req.seed !== undefined ? req.seed + i : resolveSeed();
          // A reference sheet's two-part prompt is left as the caller wrote it; the first-frame line only
          // applies to a plain start image, and never alongside a sheet (see ltx_prompt.ts).
          const prompt = formatLtxPrompt(req.prompt, { firstFrame: Boolean(refName) && !sheetName });
          const negativePrompt = req.negativePrompt || (sheetName ? LTX_INGREDIENTS_NEGATIVE : undefined);
          const workflow = buildLtxIc({
            prompt,
            negativePrompt,
            width,
            height,
            length,
            seed,
            controlVideo: controlName,
            refImage: refName,
            preprocess: req.controlPreprocess ?? 'canny',
            loras: loras.filter((l) => l.family === 'ltx2'),
            twoStage,
            controlStrength: req.controlStrength,
            layout,
            keyframes,
            referenceSheetVideo: sheetName,
            audioFile: icAudioFile,
          });
          const promptId = await ctx.comfy.queuePrompt(workflow);
          await ctx.comfy.waitFor(promptId, workflow, (frac) => ctx.setProgress((i + frac) / videoCount, `Rendering ${i + 1}/${videoCount}`));
          for (const file of await ctx.comfy.getOutputs(promptId)) {
            const asset = await saveComfyOutput(ctx.comfy, file, {
              origin: 'generated',
              prompt,
              engine: 'ltx_ic',
              params: { ...req, seed, videoModel: 'ltx_2_5' },
              jobId: job.id,
              projectId: req.projectId,
              shotId: req.shotId,
              fps: LTX_FPS,
            });
            ctx.addOutput(asset.id);
          }
          if (ctx.isCanceled()) return;
        }
        break;
      }
      case 'h3_ref': {
        // Reference-to-video: sheets (identity) + optional reference videos (camera, timing, or footage) + prompt → clip with sound.
        const refIds = (req.referenceAssetIds ?? []).slice(0, 9);
        const vidIds = (req.referenceVideoAssetIds ?? []).slice(0, 3);
        if (!refIds.length && !vidIds.length) throw Object.assign(new Error('h3_ref needs at least one reference image or video'), { status: 400 });
        const quality = req.quality ?? 'fast';
        const size = gridSize(quality, req.aspect, 32);
        const sec = clampDuration(req.durationSec ?? 5, 'minimax_h3', { quality });
        if (quality === 'hd' && vidIds.length) {
          // Fail before uploading anything rather than minutes later with a ComfyUI out-of-memory error.
          const tooBig = refVideoHdFit(sec, (await ctx.comfy.systemStats()).vramTotalMB);
          if (tooBig) throw Object.assign(new Error(tooBig), { status: 400 });
        }
        const length = h3FramesForDuration(sec);
        const refImages: string[] = [];
        for (const id of refIds) refImages.push(await uploadAssetToComfy(ctx.comfy, requireAsset(id)));
        const refVideos: string[] = [];
        for (const id of vidIds) {
          const a = requireAsset(id);
          if (a.kind !== 'video') throw Object.assign(new Error(`Reference ${id} is not a video`), { status: 400 });
          refVideos.push(await ctx.comfy.uploadImage(await prepareReferenceVideo(assetDiskPath(a), { width: size.width, height: size.height, maxSec: 15 }), `${a.id}_ref24.mp4`));
        }
        const labels = refIds.map((id, i) => requireAsset(id).prompt?.slice(0, 80) || `reference image ${i + 1}`);
        const prompt = formatH3RefPrompt(req.prompt, { imageLabels: labels, videoLabels: vidIds.map((_id, i) => `reference video ${i + 1}`) });
        const videoCount = Math.max(1, Math.min(2, count));
        for (let i = 0; i < videoCount; i++) {
          const seed = req.seed !== undefined ? req.seed + i : resolveSeed();
          const workflow = buildMiniMaxH3Ref({ prompt, width: size.width, height: size.height, length, seed, refImages, refVideos, refImageSize: req.referenceImageSize, loras: loras.filter((l) => l.family === 'minimax_h3') });
          const promptId = await ctx.comfy.queuePrompt(workflow);
          await ctx.comfy.waitFor(promptId, workflow, (frac) => ctx.setProgress((i + frac) / videoCount, `Rendering ${i + 1}/${videoCount}`));
          for (const file of await ctx.comfy.getOutputs(promptId)) {
            const asset = await saveComfyOutput(ctx.comfy, file, { origin: 'generated', prompt, engine: 'h3_ref', params: { ...req, seed, videoModel: 'minimax_h3' }, jobId: job.id, projectId: req.projectId, shotId: req.shotId, fps: H3_FPS });
            ctx.addOutput(asset.id);
          }
          if (ctx.isCanceled()) return;
        }
        break;
      }
      case 'wan_t2v': {
        const movePhrase = CAMERA_MOVE_BY_ID[req.cameraMove ?? 'static']?.phrase ?? '';
        const prompt = [req.prompt, movePhrase].filter(Boolean).join(' ');
        const videoCount = Math.max(1, Math.min(2, count));
        const model = await pickVideoModel(ctx.comfy, { loras, textOnly: true, prefer: req.videoModel });
        if (!model) throw new Error('No video model is installed on this pod');
        // H3, LTX-2.5 and Wan T2V render straight from text; otherwise Z-Image keyframe → Wan I2V.
        const direct = model !== 'wan' || (await computeFileAvailability(ctx.comfy)).wan_t2v;
        for (let i = 0; i < videoCount; i++) {
          const seed = req.seed !== undefined ? req.seed + i : resolveSeed();
          if (direct) {
            const clip = await renderClip(ctx.comfy, model, clipRequest(req, prompt, seed, loras), (frac) =>
              ctx.setProgress((i + frac) / videoCount, `Animating ${i + 1}/${videoCount}`),
            );
            await saveClip(ctx, job, req, clip, prompt, 'wan_t2v', seed);
          } else {
            // Weight the (cheap) keyframe stage at 20%.
            const imgSize = IMAGE_SIZES[req.aspect];
            const kfWorkflow = buildZImage({ prompt: req.prompt, width: imgSize.width, height: imgSize.height, seed, batch: 1 });
            const kfPromptId = await ctx.comfy.queuePrompt(kfWorkflow);
            await ctx.comfy.waitFor(kfPromptId, kfWorkflow, (frac) => ctx.setProgress((i + frac * 0.2) / videoCount, `Keyframe ${i + 1}/${videoCount}`));
            const kfOutputs = await ctx.comfy.getOutputs(kfPromptId);
            const kfFile = kfOutputs[0];
            if (!kfFile) throw new Error('wan_t2v fallback: no keyframe produced');
            const kfAsset = await saveComfyOutput(ctx.comfy, kfFile, {
              origin: 'generated',
              prompt: req.prompt,
              engine: 'zimage',
              params: { ...req, seed },
              jobId: job.id,
              projectId: req.projectId,
              shotId: req.shotId,
            });
            ctx.addOutput(kfAsset.id);
            const kfName = await uploadAssetToComfy(ctx.comfy, kfAsset);
            const clip = await renderClip(ctx.comfy, 'wan', clipRequest(req, prompt, seed, loras, kfName), (frac) =>
              ctx.setProgress((i + 0.2 + frac * 0.8) / videoCount, `Animating ${i + 1}/${videoCount}`),
            );
            await saveClip(ctx, job, req, clip, prompt, 'wan_t2v', seed);
          }
          if (ctx.isCanceled()) return;
        }
        break;
      }
      case 'wan_animate': {
        // Perform: [character image, driving video] → the character performing the recording.
        const [refId, videoId] = req.inputAssetIds ?? [];
        const ref = refId ? requireAsset(refId) : undefined;
        const drive = videoId ? requireAsset(videoId) : undefined;
        if (!ref || ref.kind !== 'image' || !drive || drive.kind !== 'video') {
          throw Object.assign(new Error('Perform needs a character image and a video of the performance.'), { status: 400 });
        }
        const size = VIDEO_SIZES.fast[req.aspect];
        // Each segment consumes 81 frames of the recording (~4 min on a 4090). Wan works at 16 fps, so a
        // 30 fps phone clip is resampled to 16 fps first: same motion and audio, about half the render time.
        const fps = WAN_FPS;
        // ComfyUI loads the whole recording into memory, so a long one is trimmed to its first 30 s.
        const driveSec = drive.durationSec ?? 5;
        const frames = Math.round(Math.min(driveSec, PERFORM_MAX_SEC) * fps);
        // Segment 1 renders 81 frames; each continuation adds 80 (its first frame overlaps the previous one).
        const segments = Math.max(1, Math.min(8, 1 + Math.ceil(Math.max(0, frames - 81) / 80)));
        // Fit (don't crop) the character into the output frame: a center-crop of a full-body portrait to
        // 16:9 keeps only the torso, and the model then has no face or feet to animate.
        let refName = await ctx.comfy.uploadImage(await fitImageToFrame(assetDiskPath(ref), size.width, size.height), `${ref.id}_fit.png`);
        // Animate 2 copies the reference image almost literally, background and padding included, and
        // barely follows the background text. So when a scene is described (and Qwen-Image-Edit is
        // installed), first stage the character in that scene at the output aspect, then animate that.
        const scene = req.prompt?.trim();
        if (scene && (await isEngineAvailable(ctx.comfy, 'qwen_edit'))) {
          const stagePrompt =
            `Replace the gray bars and the entire background with: ${scene}. ` +
            'Keep the person exactly the same: face, hair, body, clothing, proportions and pose. Show them full body, ' +
            'centered, natural lighting that matches the new scene. Photorealistic, cinematic.';
          const stageWf = buildQwenEdit({ images: [refName], prompt: stagePrompt, seed: resolveSeed() });
          const stageId = await ctx.comfy.queuePrompt(stageWf);
          await ctx.comfy.waitFor(stageId, stageWf, (frac) => ctx.setProgress(frac * 0.15, 'Placing your character in the scene'));
          const [staged] = await ctx.comfy.getOutputs(stageId);
          if (staged) {
            const stagedAsset = await saveComfyOutput(ctx.comfy, staged, { origin: 'generated', prompt: stagePrompt, engine: 'qwen_edit', jobId: job.id, projectId: req.projectId });
            refName = await ctx.comfy.uploadImage(await fitImageToFrame(assetDiskPath(stagedAsset), size.width, size.height, 'crop'), `${stagedAsset.id}_ref.png`);
          }
        }
        const videoName =
          (drive.fps ?? 30) > WAN_FPS + 0.5 || driveSec > PERFORM_MAX_SEC
            ? await ctx.comfy.uploadImage(await resampleVideo(assetDiskPath(drive), WAN_FPS, PERFORM_MAX_SEC), `${drive.id}_16fps.mp4`)
            : (await uploadInputs(ctx, [drive.id]))[0]!;
        const seed = req.seed ?? resolveSeed();
        const workflow = buildWanAnimate2({
          referenceImage: refName!,
          drivingVideo: videoName!,
          // Official Animate 2 prompt format: character appearance + background, on separate lines.
          prompt: [
            `Character appearance description: ${req.characterPrompt?.trim() || 'the character exactly as shown in the reference image'}.`,
            `Background description: ${req.prompt?.trim() || 'a simple, softly lit studio'}.`,
          ].join('\n'),
          motionPrompt: req.motionPrompt || 'A person moving naturally, performing to the camera.',
          negativePrompt: req.negativePrompt || WAN_NEGATIVE,
          width: size.width,
          height: size.height,
          segments,
          seed,
        });
        const promptId = await ctx.comfy.queuePrompt(workflow);
        // Progress is weighted per sampler (one per segment), so frac maps to the current part.
        await ctx.comfy.waitFor(promptId, workflow, (frac) =>
          ctx.setProgress(0.15 + frac * 0.85, segments > 1 ? `Performing · part ${Math.min(segments, Math.floor(frac * segments) + 1)} of ${segments}` : 'Performing'),
        );
        for (const file of await ctx.comfy.getOutputs(promptId)) {
          const asset = await saveComfyOutput(ctx.comfy, file, {
            origin: 'generated',
            prompt: req.prompt,
            engine: 'wan_animate',
            params: { ...req, seed, segments },
            jobId: job.id,
            projectId: req.projectId,
            shotId: req.shotId,
            fps,
          });
          ctx.addOutput(asset.id);
        }
        break;
      }
      default:
        throw new Error(`Unknown engine "${req.engine}"`);
    }
  });
}

registerGenerateRunner();
