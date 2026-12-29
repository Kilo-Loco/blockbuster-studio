// Ming-Image 0.2 was trained on layered JSON captions; plain sentences also work. This builds that caption from a
// checked layout, following the model's own prompt rules (the t2i rewriter prompt in inclusionAI's Ming-Image repo):
// exactly `canvas_settings` + `layers`, layers from the background to the topmost, boxes normalized inside the canvas.
import { z } from 'zod';
import { IMAGE_SIZES } from '../../shared/presets';
import type { AspectRatio } from '../../shared/types';

const unit = z.number().min(0).max(1);
/** Rounding slack for a box that ends exactly on the canvas edge. */
const EDGE = 0.0015;

export const MingLayoutSchema = z.object({
  lighting: z.string().min(1).describe('Light for the whole picture: source, direction, quality, shadows'),
  style: z.string().min(1).describe('Medium, look, lens and framing for the whole picture, e.g. "hand-drawn 2D anime film still, flat cel shading, wide shot from below"'),
  layers: z
    .array(
      z.object({
        description: z
          .string()
          .min(1)
          .describe('Everything visible in this group: pose, material, colors, position of parts. Keep a person or object whole in one layer. Write text to be rendered in quotes, once. Name references as "from image 1"'),
        box: z
          .object({ cx: unit.describe('Center, from the left'), cy: unit.describe('Center, from the top'), w: unit, h: unit })
          .refine((b) => b.w > 0 && b.h > 0 && b.cx - b.w / 2 >= -EDGE && b.cx + b.w / 2 <= 1 + EDGE && b.cy - b.h / 2 >= -EDGE && b.cy + b.h / 2 <= 1 + EDGE, 'the box must have a size and stay inside the canvas')
          .describe('Where it is, as fractions of the canvas (0-1)'),
        relation: z.string().min(1).describe('Only how it relates to other layers: what it belongs to, is aligned with, covers or is covered by'),
        colors: z.array(z.string().regex(/^#[0-9a-fA-F]{6}$/, 'use #RRGGBB')).min(1).max(8).describe('Its main colors as #RRGGBB'),
      }),
    )
    .min(1)
    .max(12)
    .describe('The fewest visible groups that describe the picture, background first, topmost last'),
});
export type MingLayout = z.infer<typeof MingLayoutSchema>;

const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);

export function buildMingPrompt(layout: MingLayout, aspect: AspectRatio): string {
  const { width, height } = IMAGE_SIZES[aspect];
  const d = gcd(width, height);
  const n = (v: number) => v.toFixed(3);
  return JSON.stringify(
    {
      canvas_settings: {
        aspect_ratio: `${width / d}:${height / d}, ${width} × ${height} px`,
        ambient_lighting: layout.lighting,
        image_style: layout.style,
      },
      layers: layout.layers.map((l) => ({
        description: l.description,
        coordinates: `cx: ${n(l.box.cx)}, cy: ${n(l.box.cy)}, w: ${n(l.box.w)}, h: ${n(l.box.h)}`,
        hierarchy_and_relation: l.relation,
        color_specs: l.colors.map((c) => c.toUpperCase()),
      })),
    },
    null,
    2,
  );
}
