import { describe, expect, it } from 'vitest';
import { layoutStoryboardSheet, wrapText, type StoryboardSheetInput } from './storyboard_sheet';

const shot = (action = 'He falls.') => ({ heading: 'Wide shot · Static · 5 s', action, path: '/f.png' });
const film = (over: Partial<StoryboardSheetInput> = {}): StoryboardSheetInput => ({ title: 'Free Fall', aspect: '16:9', references: [], scenes: [{ title: 'EXT. SKY', shots: [shot(), shot(), shot(), shot()] }], ...over });

describe('wrapText', () => {
  it('breaks on words and marks text it had to cut', () => {
    const lines = wrapText('one two three four five six seven eight nine ten', 200, 20, 2);
    expect(lines).toHaveLength(2);
    expect(lines[1]!.endsWith('…')).toBe(true);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(17);
  });
  it('keeps short text whole and drops nothing for empty text', () => {
    expect(wrapText('He wakes.', 500, 18, 3)).toEqual(['He wakes.']);
    expect(wrapText('  ', 500, 18, 3)).toEqual([]);
  });
  it('shortens a single word that is too long for a line', () => {
    expect(wrapText('a'.repeat(80), 200, 20, 3)[0]!.length).toBeLessThanOrEqual(17);
  });
});

describe('layoutStoryboardSheet', () => {
  it('numbers shots across scenes and keeps every tile on the page without overlap', () => {
    const l = layoutStoryboardSheet(
      film({
        references: [
          { label: 'Kai', path: '/a.png', wide: false },
          { label: 'Kai, all sides', path: '/b.png', wide: true },
          { label: 'Sky', path: '/c.png', wide: true },
          { label: 'Lake', path: '/d.png', wide: true },
        ],
        scenes: [{ title: 'EXT. SKY', shots: [shot('word '.repeat(80)), shot()] }, { title: 'EXT. LAKE', shots: [shot(), shot(), shot(), shot()] }],
      }),
    );
    expect(l.texts.filter((t) => /^\d+\. /.test(t.text)).map((t) => t.text[0])).toEqual(['1', '2', '3', '4', '5', '6']);
    for (const b of l.boxes) {
      expect(b.x + b.w).toBeLessThanOrEqual(l.width);
      expect(b.y + b.h).toBeLessThanOrEqual(l.height);
    }
    for (const [i, a] of l.boxes.entries())
      for (const b of l.boxes.slice(i + 1)) expect(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y).toBe(true);
    // Long action text stays inside its own tile.
    for (const t of l.texts) expect(t.y + t.size).toBeLessThanOrEqual(l.height);
  });

  it('fits more columns for upright films, and says when a frame is missing', () => {
    const upright = layoutStoryboardSheet(film({ aspect: '9:16', scenes: [{ title: 'S', shots: [shot(), shot(), shot(), shot(), { ...shot(), path: undefined }] }] }));
    expect(new Set(upright.images.map((i) => i.y)).size).toBe(1);
    expect(upright.texts.filter((t) => t.text === 'No frame yet')).toHaveLength(1);
  });
});
