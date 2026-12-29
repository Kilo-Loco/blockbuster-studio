import { describe, expect, it } from 'vitest';
import { cuePlacement, loudestMoment, soundtrackArgs } from './sound';

/** Interleaved stereo at 1 kHz: `level(t)` gives the amplitude at second t. */
function pcm(seconds: number, level: (t: number) => number): Float32Array {
  const out = new Float32Array(seconds * 1000 * 2);
  for (let i = 0; i < out.length / 2; i++) out[2 * i] = out[2 * i + 1] = level(i / 1000) * (i % 2 ? 1 : -1);
  return out;
}

describe('loudestMoment', () => {
  it('finds the hit and the peak', () => {
    const { peak, atSec } = loudestMoment(pcm(2, (t) => (t >= 1.2 && t < 1.25 ? 0.8 : 0.1)), 1000);
    expect(peak).toBeCloseTo(0.8);
    expect(atSec).toBeCloseTo(1.2, 1);
  });

  it('reports silence as peak 0', () => {
    expect(loudestMoment(new Float32Array(200), 1000)).toEqual({ peak: 0, atSec: 0 });
  });
});

describe('cuePlacement', () => {
  const sound = { durationSec: 3, peakAtSec: 0.4 };

  it('starts a sound at startSec and cuts it at the end of the film', () => {
    expect(cuePlacement({ startSec: 8 }, sound, 10)).toEqual({ at: 8, from: 0, length: 2 });
  });

  it('puts the loudest moment on hitSec', () => {
    expect(cuePlacement({ hitSec: 5 }, sound, 10)).toEqual({ at: 4.6, from: 0, length: 3 });
  });

  it('drops the lead-in when the hit is right at the start of the film', () => {
    const p = cuePlacement({ hitSec: 0.1 }, sound, 10)!;
    expect(p.at).toBe(0);
    expect(p.from).toBeCloseTo(0.3);
    expect(p.length).toBeCloseTo(2.7);
  });

  it('honors a shorter durationSec', () => {
    expect(cuePlacement({ startSec: 1, durationSec: 0.5 }, sound, 10)).toEqual({ at: 1, from: 0, length: 0.5 });
  });

  it('is null when nothing of the sound falls inside the film', () => {
    expect(cuePlacement({ startSec: 10 }, sound, 10)).toBeNull();
  });
});

describe('soundtrackArgs', () => {
  const base = { video: 'film.mp4', out: 'out.mp4', durationSec: 10, originalGainDb: 0 };
  const cue = { file: 'wind.wav', at: 0, from: 0, length: 10, gainDb: -12, fadeInSec: 1, fadeOutSec: 2 };
  const filter = (args: string[]) => args[args.indexOf('-filter_complex') + 1]!;

  it('copies the picture untouched and mixes each cue at its own level and time', () => {
    const args = soundtrackArgs({ ...base, originalAudio: false, cues: [cue, { ...cue, file: 'slap.wav', at: 4.5, length: 1, gainDb: 0, fadeInSec: 0, fadeOutSec: 0.05 }] });
    expect(args.join(' ')).toContain('-c:v copy');
    const f = filter(args);
    expect(f).toContain('[1:a]');
    expect(f).toContain('volume=-12dB');
    expect(f).toContain('afade=t=out:st=8.000:d=2.000');
    expect(f).toContain('adelay=216000S:all=1');
    expect(f).toContain('amix=inputs=3:duration=first:normalize=0');
    expect(f).not.toContain('[0:a]');
  });

  it("keeps the film's own sound underneath when asked", () => {
    const f = filter(soundtrackArgs({ ...base, originalAudio: true, originalGainDb: -6, cues: [cue] }));
    expect(f).toContain('[0:a]');
    expect(f).toContain('volume=-6dB');
    expect(f).toContain('amix=inputs=3');
  });

  it('never fades for longer than the sound lasts', () => {
    const f = filter(soundtrackArgs({ ...base, originalAudio: false, cues: [{ ...cue, length: 1, fadeInSec: 5, fadeOutSec: 5 }] }));
    expect(f).toContain('afade=t=in:d=0.500');
    expect(f).toContain('afade=t=out:st=0.500:d=0.500');
  });
});
