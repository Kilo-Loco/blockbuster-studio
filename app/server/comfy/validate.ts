// Validates every workflow builder against a real ComfyUI's /prompt validation.
// ComfyUI checks node types, input names/types and that every model/LoRA/image filename exists,
// so point it at an instance with (placeholder) model files present. Accepted prompts are removed
// from the queue immediately, so nothing is actually executed.
//
//   COMFY_URL=http://127.0.0.1:8199 VALIDATE_IMAGE=example.png VALIDATE_LORA=test_character.safetensors npm run validate:workflows

import {
  buildLtx25,
  buildLtxIc,
  buildMiniMaxH3,
  buildMiniMaxH3Ref,
  buildMingImage,
  buildQwenEdit,
  buildSeedVR2Upscale,
  buildStableAudio,
  buildWanAnimate2,
  buildWanFunControl,
  buildWanI2V,
  buildWanT2V,
  buildWanVace,
  buildZImage,
  h3FramesForDuration,
  ltxFramesForDuration,
  type ApiWorkflow,
} from './workflows';
import { WAN_NEGATIVE } from '../../shared/presets';

const COMFY = process.env.COMFY_URL ?? 'http://127.0.0.1:8199';
const IMG = process.env.VALIDATE_IMAGE ?? 'example.png';
const LORA = process.env.VALIDATE_LORA ?? 'test_character.safetensors';
const VID = process.env.VALIDATE_VIDEO ?? 'drive.mp4';

const wanBase = { prompt: 'a cat walks', negativePrompt: WAN_NEGATIVE, width: 832, height: 480, length: 81, fps: 16, seed: 42 };

const cases: [string, ApiWorkflow][] = [
  ['zimage', buildZImage({ prompt: 'a cat', width: 1344, height: 768, seed: 1 })],
  ['zimage+lora+batch', buildZImage({ prompt: 'a cat', width: 1024, height: 1024, seed: 1, batch: 4, loras: [{ filename: LORA, strength: 0.8 }] })],
  ['qwen_edit 1 image', buildQwenEdit({ images: [IMG], prompt: 'make it night', seed: 3 })],
  ['qwen_edit 3 images', buildQwenEdit({ images: [IMG, IMG, IMG], prompt: 'put the person from image 2 and image 3 into image 1', seed: 3, loras: [{ filename: LORA, strength: 1 }] })],
  ['qwen_edit slow', buildQwenEdit({ images: [IMG], prompt: 'x', seed: 3, fast: false })],
  ['ming_image text', buildMingImage({ prompt: 'a cat', width: 1344, height: 768, seed: 3 })],
  ['ming_image 3 images', buildMingImage({ images: [IMG, IMG, IMG], prompt: 'put the person from image 2 into image 1', width: 1344, height: 768, seed: 3 })],
  ['qwen_angle', buildQwenEdit({ images: [IMG], prompt: '<sks> front-right quarter view elevated shot medium shot', seed: 3, angles: true })],
  ['wan_i2v fast', buildWanI2V({ ...wanBase, startImage: IMG })],
  ['wan_i2v slow + loras', buildWanI2V({ ...wanBase, startImage: IMG, fast: false, loras: [{ filename: LORA, strength: 0.8, expert: 'both' }] })],
  ['wan_flf2v', buildWanI2V({ ...wanBase, startImage: IMG, endImage: IMG })],
  ['wan_t2v', buildWanT2V({ ...wanBase, loras: [{ filename: LORA, strength: 1 }] })],
  ['wan_animate 1 seg', buildWanAnimate2({ referenceImage: IMG, drivingVideo: VID, prompt: 'a knight in armor, castle courtyard', motionPrompt: 'a person dancing', negativePrompt: WAN_NEGATIVE, width: 480, height: 832, segments: 1, seed: 5 })],
  ['minimax_h3 t2v', buildMiniMaxH3({ prompt: 'a cat walks. Audio: rain', width: 864, height: 480, length: h3FramesForDuration(5), seed: 7 })],
  ['minimax_h3 i2v', buildMiniMaxH3({ prompt: 'a cat walks', width: 864, height: 480, length: h3FramesForDuration(5), seed: 7, startImage: IMG })],
  ['minimax_h3 i2v + user lora', buildMiniMaxH3({ prompt: 'a cat walks', width: 864, height: 480, length: h3FramesForDuration(5), seed: 7, startImage: IMG, loras: [{ filename: LORA, strength: 0.9, family: 'minimax_h3' }] })],
  ['minimax_h3 flf2v', buildMiniMaxH3({ prompt: 'a cat walks', width: 1280, height: 736, length: h3FramesForDuration(7), seed: 7, startImage: IMG, endImage: IMG })],
  ['ltx_2_5 t2v', buildLtx25({ prompt: 'a cat walks. Sound: rain', width: 832, height: 512, length: ltxFramesForDuration(5), seed: 7 })],
  ['ltx_2_5 i2v', buildLtx25({ prompt: 'a cat walks', width: 832, height: 512, length: ltxFramesForDuration(5), seed: 7, startImage: IMG })],
  ['ltx_2_5 i2v + user lora', buildLtx25({ prompt: 'a cat walks', width: 832, height: 512, length: ltxFramesForDuration(5), seed: 7, startImage: IMG, loras: [{ filename: LORA, strength: 0.9, family: 'ltx2' }] })],
  ['ltx_2_5 flf2v', buildLtx25({ prompt: 'a cat walks', width: 1280, height: 704, length: ltxFramesForDuration(5), seed: 7, startImage: IMG, endImage: IMG })],
  ['wan_control canny + ref', buildWanFunControl({ ...wanBase, controlVideo: VID, refImage: IMG })],
  ['wan_control raw, no ref, slow', buildWanFunControl({ ...wanBase, controlVideo: VID, preprocess: 'none', fast: false })],
  ['wan_vace canny + ref', buildWanVace({ ...wanBase, controlVideo: VID, refImage: IMG })],
  ['wan_vace raw, no ref, slow', buildWanVace({ ...wanBase, controlVideo: VID, preprocess: 'none', fast: false })],
  ['ltx_ic canny + ref', buildLtxIc({ prompt: 'a cat walks', width: 832, height: 512, length: ltxFramesForDuration(5), seed: 7, controlVideo: VID, refImage: IMG })],
  ['ltx_ic raw, no ref', buildLtxIc({ prompt: 'a cat walks', width: 832, height: 512, length: ltxFramesForDuration(5), seed: 7, controlVideo: VID, preprocess: 'none' })],
  ['ltx_ic + user lora', buildLtxIc({ prompt: 'a cat walks', width: 832, height: 512, length: ltxFramesForDuration(5), seed: 7, controlVideo: VID, refImage: IMG, loras: [{ filename: LORA, strength: 0.9, family: 'ltx2' }] })],
  ['ltx_ic control strength 0.6', buildLtxIc({ prompt: 'a cat walks', width: 832, height: 512, length: ltxFramesForDuration(5), seed: 7, controlVideo: VID, controlStrength: 0.6 })],
  [
    'ltx_ic keyframes + end frame, hd',
    buildLtxIc({
      prompt: 'a cat walks',
      width: 1280,
      height: 704,
      length: ltxFramesForDuration(5),
      seed: 7,
      controlVideo: VID,
      twoStage: true,
      keyframes: [
        { image: IMG, timeSec: 2 },
        { image: IMG, timeSec: 5, strength: 1 },
      ],
    }),
  ],
  ['ltx_ic layout, hd', buildLtxIc({ prompt: 'a cat walks', width: 1920, height: 1088, length: 73, seed: 7, controlVideo: VID, refImage: IMG, layout: true, twoStage: true })],
  ['ltx_ic sheet only', buildLtxIc({ prompt: 'Reference sheet: a cat. Generated video: the cat walks.', width: 832, height: 512, length: ltxFramesForDuration(5), seed: 7, negativePrompt: 'worst quality', referenceSheetVideo: VID })],
  ['ltx_ic sheet + control (experimental)', buildLtxIc({ prompt: 'Reference sheet: a cat. Generated video: the cat walks.', width: 832, height: 512, length: ltxFramesForDuration(5), seed: 7, controlVideo: VID, referenceSheetVideo: VID })],
  ['h3_ref 2 images + video', buildMiniMaxH3Ref({ prompt: 'subject_definitions:\n<Subject 1> is a cat.\nsummary: a cat walks.\nretention_analysis:\n<Subject 1>: fully_preserved - x\ndetailed_description: [Shot 1] the cat walks.\noverall_soundscape: wind\nnon_diegetic_music: No music.', width: 832, height: 480, length: h3FramesForDuration(4), seed: 9, refImages: [IMG, IMG], refVideos: [VID] })],
  ['wan_animate 3 seg', buildWanAnimate2({ referenceImage: IMG, drivingVideo: VID, prompt: 'a knight', motionPrompt: 'a person dancing', negativePrompt: WAN_NEGATIVE, width: 832, height: 480, segments: 3, seed: 5 })],
  ['upscale_4k', buildSeedVR2Upscale({ video: VID, resolution: 2160, fps: 24, seed: 42 })],
  ['sound', buildStableAudio({ prompt: 'a door slams', seconds: 2, seed: 42 })],
];

let failed = 0;
for (const [name, prompt] of cases) {
  const res = await fetch(`${COMFY}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt, client_id: 'validator' }),
  });
  const body = (await res.json()) as { prompt_id?: string; error?: unknown; node_errors?: Record<string, unknown> };
  const ok = res.ok && body.prompt_id && Object.keys(body.node_errors ?? {}).length === 0;
  if (body.prompt_id) {
    await fetch(`${COMFY}/queue`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delete: [body.prompt_id] }) });
  }
  console.log(`${ok ? '✓' : '✗'} ${name}`);
  if (!ok) {
    failed++;
    console.log(JSON.stringify({ error: body.error, node_errors: body.node_errors }, null, 2));
  }
}
await fetch(`${COMFY}/interrupt`, { method: 'POST' });
if (failed) {
  console.error(`${failed} workflow(s) failed validation`);
  process.exit(1);
}
console.log('All workflows valid.');
