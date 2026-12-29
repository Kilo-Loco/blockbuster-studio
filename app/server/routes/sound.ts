import { Hono } from 'hono';
import type { ZodError } from 'zod';
import type { ComfyClient } from '../comfy/client';
import { projects as projectsRepo } from '../db';
import { enqueue } from '../pipeline/queue';
import { SOUNDS_OFF, SoundSchema, SoundtrackSchema, placeCues, soundtrackVideo } from '../pipeline/sound';
import { withStatusUrl } from '../pipeline/wait';
import { isEngineAvailable } from '../system';

const firstIssue = (err: ZodError) => err.issues.slice(0, 3).map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ');

export function soundRoutes(comfy: ComfyClient) {
  const app = new Hono();

  // Text → sound effect, ambience or music (Stable Audio 3); the job's outputs are audio assets.
  app.post('/api/sounds', async (c) => {
    const parsed = SoundSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: firstIssue(parsed.error) }, 400);
    const req = parsed.data;
    if (req.projectId && !projectsRepo.get(req.projectId)) return c.json({ error: 'Project not found' }, 404);
    if (!(await isEngineAvailable(comfy, 'sound'))) return c.json({ error: SOUNDS_OFF }, 409);
    return c.json(withStatusUrl(enqueue({ type: 'sound_effect', title: `Sound: ${req.prompt.slice(0, 60)}`, params: { ...req }, projectId: req.projectId })), 202);
  });

  // Timed sounds laid onto a finished video as one track; the job's output is the new video.
  app.post('/api/soundtracks', async (c) => {
    const parsed = SoundtrackSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: firstIssue(parsed.error) }, 400);
    const req = parsed.data;
    try {
      placeCues(req.cues, soundtrackVideo(req).durationSec ?? 0); // a wrong id or time fails now, not in the queue
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
    return c.json(withStatusUrl(enqueue({ type: 'soundtrack', title: `Soundtrack: ${req.cues.length} sound${req.cues.length === 1 ? '' : 's'}`, params: { ...req }, projectId: req.projectId })), 202);
  });

  return app;
}
