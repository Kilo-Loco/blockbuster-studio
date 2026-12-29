import { describe, expect, it } from 'vitest';
import { buildMingImage, MODEL_FILES } from '../comfy/workflows';
import { buildMingPrompt, MingLayoutSchema } from './ming_prompt';

const layer = { description: 'A red kite', box: { cx: 0.5, cy: 0.25, w: 0.5, h: 0.5 }, relation: 'Above the hills', colors: ['#ff0000'] };
const layout = { lighting: 'Noon sun', style: 'Ink drawing', layers: [layer] };

describe('buildMingPrompt', () => {
  it('writes exactly the keys and value formats the model was trained on', () => {
    const p = JSON.parse(buildMingPrompt(layout, '1:1'));
    expect(p).toEqual({
      canvas_settings: { aspect_ratio: '1:1, 1024 × 1024 px', ambient_lighting: 'Noon sun', image_style: 'Ink drawing' },
      layers: [{ description: 'A red kite', coordinates: 'cx: 0.500, cy: 0.250, w: 0.500, h: 0.500', hierarchy_and_relation: 'Above the hills', color_specs: ['#FF0000'] }],
    });
  });

  it('refuses boxes outside the canvas, bad colors and an empty picture', () => {
    const ok = (over: object) => MingLayoutSchema.safeParse({ ...layout, layers: [{ ...layer, ...over }] }).success;
    expect(ok({})).toBe(true);
    expect(ok({ box: { cx: 0.9, cy: 0.5, w: 0.5, h: 0.5 } })).toBe(false);
    expect(ok({ box: { cx: 0.5, cy: 0.5, w: 0, h: 0.5 } })).toBe(false);
    expect(ok({ colors: ['red'] })).toBe(false);
    expect(MingLayoutSchema.safeParse({ ...layout, layers: [] }).success).toBe(false);
  });
});

describe('buildMingImage', () => {
  const build = (images: string[]) => buildMingImage({ images, prompt: 'x', width: 1344, height: 768, seed: 1 });
  const types = (w: ReturnType<typeof build>) => Object.values(w).map((n) => n.class_type);

  it('uses the text encoder without images, and one numbered input per image with them', () => {
    expect(types(build([]))).toEqual(expect.arrayContaining(['CLIPTextEncode', 'KSamplerSelect']));
    const w = build(['a.png', 'b.png']);
    const edit = Object.values(w).find((n) => n.class_type === 'TextEncodeMingImageEdit')!;
    const file = (link: unknown) => w[(link as [string, number])[0]]!.inputs.image;
    expect([file(edit.inputs['images.image_1']), file(edit.inputs['images.image_2'])]).toEqual(['a.png', 'b.png']);
    expect(types(w)).toContain('SamplerLCM');
    expect(types(w)).not.toContain('CLIPTextEncode');
    expect(() => build(Array(9).fill('a.png'))).toThrow(/at most 8/);
  });

  it('links only to nodes that exist and loads the installed files', () => {
    const w = build(['a.png']);
    for (const n of Object.values(w)) for (const v of Object.values(n.inputs)) if (Array.isArray(v)) expect(w[v[0] as string]).toBeDefined();
    expect(Object.values(w).find((n) => n.class_type === 'UNETLoader')!.inputs.unet_name).toBe(MODEL_FILES.ming.unet);
  });
});
