import { describe, expect, it } from 'vitest';
import {
  Engine,
  STEPS_PER_BAR,
  STYLES,
  SimulatedSource,
  stepDuration,
  type NoteEvent,
  type Style,
} from '../src';

/** What makes the music easy to listen to for long, measured on whole pieces. */
function piece(style: Style, seed: number) {
  const engine = new Engine({ style, seed, form: {} });
  const sensors = new SimulatedSource(seed);
  for (const d of sensors.descriptors) engine.hub.announce(d);
  const dt = stepDuration(style.defaultTempo);
  const events: NoteEvent[] = [];
  /** Per bar: the section it is in, what kind that is, and the chord's degree. */
  const bars: { section: number; kind: string; degree: number }[] = [];
  let step = 0;
  for (; step < 400 * STEPS_PER_BAR && !engine.ended; step++) {
    engine.hub.pushAll(sensors.sampleAt(step * dt));
    events.push(...engine.tick(dt));
    if (step % STEPS_PER_BAR === 0) {
      const { form, snapshot } = engine.view();
      bars.push({
        section: (form?.sections.length ?? 1) - 1,
        kind: form?.sections.at(-1)?.kind ?? '',
        degree: snapshot.chord.degree,
      });
    }
  }
  return { events, bars, minutes: (step * dt) / 60, dt };
}

describe('Easy to listen to for long', () => {
  for (const style of STYLES) {
    it(`${style.name}: effects are rare and tunes breathe`, () => {
      const { events, minutes, dt } = piece(style, 3);
      const fx = events.filter((e) => e.fx);
      expect(fx.length / minutes).toBeLessThan(7);
      // The tunes stop for half a bar at least once every two minutes.
      const tune = events.filter((e) => e.role === 'lead' || e.role === 'arp');
      let start = tune[0]?.step ?? 0;
      let end = start;
      for (const e of tune) {
        if (e.step - end >= STEPS_PER_BAR / 2) start = e.step;
        end = Math.max(end, e.step + e.durSteps);
        expect((end - start) * dt).toBeLessThan(120);
      }
    });
  }

  it(
    'the riff comes back on its own chords, whatever the sensors did meanwhile',
    { timeout: 30_000 },
    () => {
      for (const style of STYLES.filter((s) => !s.palette.chordScales)) {
        const { bars } = piece(style, 5);
        const openings = new Map<number, number[]>();
        for (const b of bars.filter((x) => x.kind === 'riff')) {
          const list = openings.get(b.section) ?? [];
          // The first half of the progression: the second may bend with the tension.
          if (list[list.length - 1] !== b.degree && list.length < 2) list.push(b.degree);
          openings.set(b.section, list);
        }
        const [first, ...later] = [...openings.values()].filter((l) => l.length === 2);
        expect(first, style.name).toBeDefined();
        for (const l of later) expect(l, style.name).toEqual(first);
      }
    },
  );
});
