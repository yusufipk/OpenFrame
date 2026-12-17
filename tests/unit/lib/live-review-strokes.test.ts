import { describe, expect, it } from 'vitest';
import { applyLiveStroke, cleanLiveStroke } from '@/lib/live-review/strokes';
import type { LiveStroke } from '@/lib/live-review/protocol';

const point = (x: number) => ({ x, y: 0.5 });
const incoming = (points: number[]) => ({
  id: 'stroke-1',
  color: '#ff0000',
  width: 2,
  points: points.map(point),
});

describe('live review cumulative strokes', () => {
  it('replaces an owned stroke as points arrive and preserves the drawn path', () => {
    const strokes: LiveStroke[] = [];
    expect(applyLiveStroke(strokes, incoming([0.1, 0.2]), 'first')).toBe('updated');
    expect(applyLiveStroke(strokes, incoming([0.1, 0.2, 0.3]), 'first')).toBe('updated');
    expect(strokes).toHaveLength(1);
    expect(strokes[0].points).toEqual([point(0.1), point(0.2), point(0.3)]);
  });

  it('rejects overwriting another participant and rewriting old points', () => {
    const strokes: LiveStroke[] = [];
    applyLiveStroke(strokes, incoming([0.1, 0.2]), 'first');
    expect(applyLiveStroke(strokes, incoming([0.1, 0.2, 0.3]), 'second')).toBe('stale');
    expect(applyLiveStroke(strokes, incoming([0.1, 0.9, 0.3]), 'first')).toBe('stale');
    expect(strokes[0].points).toEqual([point(0.1), point(0.2)]);
  });

  // Whatever is stored for a stroke is replayed to every participant in each
  // snapshot, so only the checked fields may be stored.
  it('keeps only the checked fields of a stroke and of its points', () => {
    const padded = {
      ...incoming([0.1, 0.2]),
      note: 'x'.repeat(50_000),
      points: [
        { x: 0.1, y: 0.5, pressure: 1, blob: 'y'.repeat(50_000) },
        { x: 0.2, y: 0.5, extra: [1, 2, 3] },
      ],
    };

    const cleaned = cleanLiveStroke(padded);

    expect(cleaned).toEqual(incoming([0.1, 0.2]));
    expect(JSON.stringify(cleaned).length).toBeLessThan(200);
    const strokes: LiveStroke[] = [];
    applyLiveStroke(strokes, cleaned, 'first');
    expect(Object.keys(strokes[0]).sort()).toEqual([
      'color',
      'id',
      'participantId',
      'points',
      'width',
    ]);
  });
});
