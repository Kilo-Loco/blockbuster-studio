// What a shot's own LoRAs will really do when it renders. The renderers silently leave out a LoRA that is made
// for another model or isn't downloaded, so a clip can look fine without ever having used it. This says so
// beforehand (GET /api/shots/:id/preview, and the MCP update_shot / preview_shot tools).
import { pickVideoModel, type VideoModel } from '../pipeline/video_backend';
import { shouldRenderScenePrevisH3, shouldRenderScenePrevisLtx } from '../pipeline/previs';
import { toLoraFiles } from '../pipeline/media';
import { isEngineAvailable } from '../system';
import { LORA_FAMILY_LABEL, VIDEO_LORA_FAMILY, VIDEO_MODEL_LABEL } from '../../shared/presets';
import type { ComfyClient } from '../comfy/client';
import type { ID, Lora, LoraRef, Scene, Shot, ShotLoraUse } from '../../shared/types';

export const isVideoLora = (l: Pick<Lora, 'family'>) => Object.values(VIDEO_LORA_FAMILY).includes(l.family);

/** The model that will render this shot's clip: the same order of branches as pipeline/shot_video.ts. */
export async function shotClipModel(comfy: ComfyClient, scene: Scene, shot: Shot, videoLoras: LoraRef[]): Promise<VideoModel | null> {
  const ltxIcAvailable = await isEngineAvailable(comfy, 'ltx_ic');
  if (shouldRenderScenePrevisLtx({ scene, shot, ltxIcAvailable })) return 'ltx_2_5';
  if (shouldRenderScenePrevisH3({ scene, shot, h3RefAvailable: await isEngineAvailable(comfy, 'h3_ref') })) return 'minimax_h3';
  if (shot.controlVideoAssetId && shot.referenceAssetIds?.length) return 'wan';
  if (shot.referenceAssetIds?.length || shot.referenceVideoAssetId) return 'minimax_h3';
  if (shot.controlVideoAssetId) return shot.videoModel === 'ltx_2_5' && ltxIcAvailable ? 'ltx_2_5' : 'wan';
  return pickVideoModel(comfy, { loras: toLoraFiles(videoLoras), textOnly: false, prefer: shot.videoModel });
}

export function describeLoraUse(input: {
  refs: LoraRef[];
  lookup: Map<ID, Lora>;
  frameMode: 'compose' | 'generate';
  clipModel: VideoModel | null;
  keyframePrompt: string;
  motionPrompt: string;
}): ShotLoraUse[] {
  return input.refs.map((ref) => {
    const lora = input.lookup.get(ref.loraId);
    const base = { loraId: ref.loraId, name: lora?.name ?? 'Unknown LoRA', strength: ref.strength };
    if (!lora) return { ...base, usedFor: null, note: 'This LoRA no longer exists.' };
    if (lora.status !== 'ready') {
      return { ...base, usedFor: null, note: lora.status === 'error' ? `Its download failed: ${lora.error ?? 'unknown error'}` : 'Still downloading; it is left out until it is ready.' };
    }
    const video = isVideoLora(lora);
    const made = LORA_FAMILY_LABEL[lora.family];
    if (video) {
      if (!input.clipModel) return { ...base, usedFor: null, note: 'No video model is installed on this pod.' };
      if (VIDEO_LORA_FAMILY[input.clipModel] !== lora.family) {
        return { ...base, usedFor: null, note: `Made for ${made}, but this shot's clip renders with ${VIDEO_MODEL_LABEL[input.clipModel]}.` };
      }
    } else {
      const frameFamily = input.frameMode === 'compose' ? 'qwen_edit' : 'zimage';
      if (lora.family !== frameFamily) {
        return { ...base, usedFor: null, note: `Made for ${made}, but this shot's frame renders with ${LORA_FAMILY_LABEL[frameFamily]} (keyframeMode ${input.frameMode}).` };
      }
    }
    const prompt = video ? input.motionPrompt : input.keyframePrompt;
    const missing = lora.triggerWord && !hasTrigger(prompt, lora.triggerWord);
    return {
      ...base,
      usedFor: video ? 'clip' : 'frame',
      ...(missing ? { note: `Its trigger word "${lora.triggerWord}" is not in the ${video ? 'motionPrompt' : 'keyframePrompt'}; the effect may be weak without it.` } : {}),
    };
  });
}

export const hasTrigger = (prompt: string, trigger: string) => prompt.toLowerCase().includes(trigger.trim().toLowerCase());
