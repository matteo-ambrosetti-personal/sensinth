import { beatStrength } from '../clock/grid';
import { clamp, expLerp, lerp } from '../math';
import { FX_IDS, FX_INFO, type FxId } from '../fx/effects';
import { LFO_SHAPES, type LfoSpec } from '../mod/lfo';
import { PARAM_INFO, TRACK_PARAMS, type TrackParam, type TrackParams } from '../mod/params';
import type { Rng } from '../random';
import type { Machine, Palette, RhythmHint } from '../styles/schema';
import { euclid } from '../theory/euclid';
import {
  MAX_TRACK_LENGTH,
  type Retrig,
  type TrackSpec,
  type Trig,
  type TrigCondition,
} from './types';

export interface GenerateOptions {
  slot: string;
  machineId: string;
  machine: Machine;
  palette: Palette;
  /** 0..1: how busy the pattern is inside the machine's density range. */
  density: number;
  /** The palette slot the track fills (see `TrackSpec.option`). */
  option?: number;
}

/** Params a p-lock may set. */
const LOCKABLE: readonly TrackParam[] = ['decay', 'tune', 'cutoff', 'timbre', 'pan', 'reso'];

/** Melodic contour steps in scale degrees and their weights: mostly steps, few leaps. */
const CONTOUR = [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5];
const CONTOUR_WEIGHTS = [1, 6, 6, 3, 3, 1, 1, 0.5, 0.5, 0.3, 0.3];

const CONDITIONS: readonly [TrigCondition, number][] = [
  [{ kind: 'ratio', a: 1, b: 2 }, 2],
  [{ kind: 'ratio', a: 2, b: 2 }, 2],
  [{ kind: 'ratio', a: 1, b: 4 }, 1],
  [{ kind: 'ratio', a: 3, b: 4 }, 1],
  [{ kind: 'ratio', a: 2, b: 3 }, 1],
  [{ kind: 'pre', not: false }, 1],
  [{ kind: 'pre', not: true }, 1],
  [{ kind: 'nei', not: false }, 1],
  [{ kind: 'nei', not: true }, 1],
  [{ kind: 'first', not: false }, 0.5],
  [{ kind: 'first', not: true }, 1],
  [{ kind: 'fill', not: true }, 1],
];

/** Writes a whole track: length, speed, base params, LFO and a pattern for its role. */
export function generateTrack(rng: Rng, o: GenerateOptions): TrackSpec {
  const { machine, palette } = o;
  const length = clamp(
    Math.round(rng.pick(machine.lengths ?? palette.lengths)),
    1,
    MAX_TRACK_LENGTH,
  );
  const scale = rng.pick(machine.scales ?? palette.scales);
  const spec: TrackSpec = {
    slot: o.slot,
    role: machine.role,
    machine: o.machineId,
    length,
    scale,
    trigs: [],
    base: baseParams(rng, machine),
    range: machine.range ?? [48, 84],
    lfo: randomLfo(rng, palette.lfoPeriod),
  };
  if (machine.patch.type === 'drum') spec.voice = machine.patch.voice;
  if (machine.pentatonic) spec.pentatonic = true;
  if (machine.fifth) spec.fifth = true;
  if (machine.blueNotes) spec.blueNotes = true;
  if (o.option !== undefined) spec.option = o.option;
  if (machine.rhythm && machine.rhythm !== 'euclid') spec.rhythm = machine.rhythm;
  spec.trigs = writePattern(rng, spec, machine, o.density);
  return spec;
}

/** Steps after which a rhythm template repeats. */
const TEMPLATE_PERIOD: Partial<Record<RhythmHint, number>> = {
  four: 4,
  offbeat: 4,
  backbeat: 8,
  pulse: 2,
  ride: 16,
  break: 16,
  walking: 4,
  charleston: 16,
};

/** How many steps a track's template repeats after, 1 for tracks with no template. */
export function templatePeriod(spec: TrackSpec): number {
  const p = spec.rhythm ? (TEMPLATE_PERIOD[spec.rhythm] ?? 1) : 1;
  return spec.rhythm === 'break' && spec.voice === 'kick' ? 32 : p;
}

/** True when step `i` is one a track's rhythm template always plays. */
function onTemplate(spec: TrackSpec, i: number): boolean {
  const s = i % 16;
  switch (spec.rhythm) {
    case 'four':
    case 'walking':
      return i % 4 === 0;
    case 'offbeat':
      return i % 4 === 2;
    case 'backbeat':
      return i % 8 === 4;
    case 'pulse':
      return i % 2 === 0;
    case 'ride':
      return [0, 4, 6, 8, 12, 14].includes(s);
    case 'break':
      if (spec.voice === 'snare' || spec.voice === 'clap') return i % 8 === 4;
      if (spec.voice === 'kick') return s === 0 || s === 10;
      return false;
    case 'charleston':
      return s === 0 || s === 6;
    default:
      return false;
  }
}

/**
 * Steps that hold a pattern together and that mutations and evolution keep:
 * the downbeat of drums and bass, and every hit of a rhythm template (the
 * kick of four on the floor, the backbeat, the ride figure…).
 */
export function anchorSteps(spec: TrackSpec): Set<number> {
  const out = new Set<number>();
  if (spec.role !== 'drum' && spec.role !== 'bass') return out;
  if (spec.trigs[0]) out.add(0);
  for (let i = 0; i < spec.length; i++) if (spec.trigs[i] && onTemplate(spec, i)) out.add(i);
  return out;
}

/** A fresh pattern for an existing track (same machine, length and speed). */
export function writePattern(
  rng: Rng,
  spec: TrackSpec,
  machine: Machine,
  density: number,
): (Trig | undefined)[] {
  const d = clamp(lerp(machine.density[0], machine.density[1], clamp(density)), 0.02, 1);
  switch (spec.role) {
    case 'drum':
      return drumPattern(rng, spec, d, machine.rhythm);
    case 'bass':
      return withSlides(rng, bassPattern(rng, spec.length, d, machine), machine);
    case 'lead':
      return withSlides(
        rng,
        machine.rhythm === 'pulse'
          ? cellPattern(rng, spec.length)
          : leadPattern(rng, spec.length, d, machine.maxLen ?? 6, !!machine.blueNotes),
        machine,
      );
    case 'arp':
      return arpPattern(rng, spec.length, d);
    case 'chords':
      return chordPattern(rng, spec.length, d, machine.rhythm);
    case 'pad':
      return padPattern(rng, spec.length);
    case 'drone': {
      const trigs: (Trig | undefined)[] = new Array(spec.length).fill(undefined);
      trigs[0] = trig(1, spec.length, { note: { tone: 0, chord: true, oct: 0 }, vel: 0.7 });
      return trigs;
    }
    case 'fx':
      return fxPattern(rng, spec.length, FX_IDS);
  }
}

/**
 * The FX lane: a few effect trigs, mostly on the last beats of a phrase,
 * with conditions so they come back now and then rather than every loop.
 */
/** Effects that halt the music; the lane leaves them to sensors and section ends. */
const LANE_SKIP: readonly FxId[] = ['tapeStop', 'brake'];

export function fxLane(rng: Rng, effects: readonly FxId[], period: [number, number]): TrackSpec {
  const length = rng.pick([32, 64]);
  return {
    slot: 'fx',
    role: 'fx',
    machine: 'fx',
    length,
    scale: 1,
    trigs: fxPattern(rng, length, effects),
    base: baseParams(rng, FX_MACHINE),
    range: [0, 0],
    lfo: randomLfo(rng, period),
  };
}

const FX_MACHINE: Machine = {
  label: 'FX lane',
  role: 'fx',
  patch: { type: 'drum', voice: 'noise', flavor: 'chip', gain: 0 },
  density: [0.05, 0.1],
};

function fxPattern(rng: Rng, n: number, effects: readonly FxId[]): (Trig | undefined)[] {
  const trigs: (Trig | undefined)[] = new Array(n).fill(undefined);
  const pool = laneEffects(effects);
  if (pool.length === 0) return trigs;
  const count = Math.max(1, Math.round((n / 64) * rng.range(0.8, 2.2)));
  for (let j = 0; j < count; j++) trigs[fxPosition(rng, n)] = fxTrig(rng, pool);
  return trigs;
}

function laneEffects(effects: readonly FxId[]): FxId[] {
  return effects.filter((f) => !LANE_SKIP.includes(f));
}

/** Effects land mostly on the last beat of a bar. */
function fxPosition(rng: Rng, n: number): number {
  const bar = rng.int(0, Math.max(0, Math.floor(n / 16) - 1));
  return Math.min(n - 1, bar * 16 + rng.pick([8, 12, 12, 14]));
}

function fxTrig(rng: Rng, effects: readonly FxId[]): Trig {
  const fx = rng.pick(effects);
  return {
    fx,
    vel: rng.range(0.5, 1),
    len: FX_INFO[fx].steps,
    prob: Math.round(rng.range(0.5, 0.95) * 20) / 20,
    cond: rng.chance(0.75) ? randomCondition(rng) : { kind: 'always' },
    micro: 0,
  };
}

/** A new trig for position `index` of an existing track, used by phrase mutations. */
export function newTrigAt(rng: Rng, spec: TrackSpec, index: number): Trig {
  const strong = index % 4 === 0;
  const vel = strong ? rng.range(0.75, 0.95) : rng.range(0.45, 0.75);
  switch (spec.role) {
    case 'drum':
      return drumTrig(rng, spec.voice ?? 'perc', index);
    case 'bass':
      return trig(1, rng.int(1, 3), { note: bassNote(rng, index, false), vel });
    case 'lead':
      return trig(1, rng.int(1, 4), {
        note: { tone: rng.int(-3, 5), chord: false, oct: 0 },
        vel,
      });
    case 'arp':
      return trig(1, 1, { note: { tone: rng.int(0, 5), chord: true, oct: 0 }, vel });
    case 'chords':
    case 'pad':
      return trig(1, rng.int(2, 8), { note: { tone: 0, chord: true, oct: 0 }, vel: vel * 0.8 });
    case 'drone':
      return trig(1, spec.length, { note: { tone: 0, chord: true, oct: 0 }, vel: 0.7 });
    case 'fx': {
      // Mutations reuse the lane's own effects.
      const own = spec.trigs.flatMap((t) => (t?.fx ? [t.fx] : []));
      return fxTrig(rng, own.length > 0 ? own : laneEffects(FX_IDS));
    }
  }
}

export function randomCondition(rng: Rng): TrigCondition {
  const i = rng.weightedIndex(CONDITIONS.map(([, w]) => w));
  return { ...(CONDITIONS[i] as [TrigCondition, number])[0] };
}

export function randomLocks(rng: Rng): Partial<Record<TrackParam, number>> {
  const locks: Partial<Record<TrackParam, number>> = {};
  const n = rng.int(1, 2);
  for (let i = 0; i < n; i++) locks[rng.pick(LOCKABLE)] = rng.next();
  return locks;
}

export function randomRetrig(rng: Rng): Retrig {
  return {
    // Thirty-seconds and triplets: faster than that is a buzz.
    count: rng.int(2, 3),
    rate: rng.pick([0.5, 0.5, 1 / 3]),
    curve: rng.range(-0.6, 0.6),
  };
}

export function randomLfo(rng: Rng, period: [number, number]): LfoSpec {
  return {
    shape: rng.pick(LFO_SHAPES),
    periodSteps: Math.round(expLerp(Math.max(2, period[0]), Math.max(3, period[1]), rng.next())),
    depth: rng.range(0.2, 0.8),
    phase: rng.next(),
    seed: rng.int(1, 2 ** 31 - 1),
  };
}

function baseParams(rng: Rng, machine: Machine): TrackParams {
  const base = {} as TrackParams;
  for (const p of TRACK_PARAMS) {
    const [lo, hi] = machine.base?.[p] ?? PARAM_INFO[p].base;
    base[p] = lo === hi ? lo : rng.range(lo, hi);
  }
  return base;
}

function trig(prob: number, len: number, extra: Partial<Trig> & { vel: number }): Trig {
  return { prob, len, cond: { kind: 'always' }, micro: 0, ...extra };
}

/** Sprinkles conditions, probabilities, micro timing and p-locks over a pattern. */
function decorate(
  rng: Rng,
  trigs: (Trig | undefined)[],
  amount: number,
  opts: { anchor?: number; retrigs?: boolean } = {},
): (Trig | undefined)[] {
  trigs.forEach((t, i) => {
    if (!t || i === opts.anchor) return;
    if (rng.chance(amount)) {
      if (rng.chance(0.45)) t.prob = Math.round(rng.range(0.3, 0.85) * 20) / 20;
      else t.cond = randomCondition(rng);
    }
    if (rng.chance(0.2)) t.micro = rng.range(-0.12, 0.12);
    if (rng.chance(0.18)) t.locks = randomLocks(rng);
    if (opts.retrigs && rng.chance(0.1)) t.retrig = randomRetrig(rng);
  });
  return trigs;
}

function drumTrig(rng: Rng, voice: string, index: number): Trig {
  const accent = index % 4 === 0;
  const t = trig(1, 1, { vel: accent ? rng.range(0.85, 1) : rng.range(0.55, 0.85) });
  if (voice === 'ohat') t.len = 2;
  return t;
}

/** Steps a rhythm template puts hits on, or undefined to use the default Euclidean rhythm. */
function templateHits(
  rng: Rng,
  rhythm: RhythmHint | undefined,
  n: number,
  voice: string,
): boolean[] | undefined {
  const at = (pred: (i: number) => boolean) => Array.from({ length: n }, (_, i) => pred(i));
  switch (rhythm) {
    case 'four':
      return at((i) => i % 4 === 0);
    case 'offbeat':
      return at((i) => i % 4 === 2);
    case 'backbeat':
      return at((i) => i % 8 === 4);
    case 'pulse':
      return at((i) => i % 2 === 0);
    case 'ride':
      // Ding, ding-da, ding, ding-da: 1, 2, 2&, 3, 4, 4&.
      return at((i) => [0, 4, 6, 8, 12, 14].includes(i % 16));
    case 'break': {
      if (voice === 'snare' || voice === 'clap') return at((i) => i % 8 === 4);
      if (voice === 'kick') {
        const extra = rng.pick([7, 11, 14]);
        return at((i) => {
          const s = i % 16;
          const second = Math.floor(i / 16) % 2 === 1;
          return s === 0 || s === 10 || (second && s === extra);
        });
      }
      return undefined;
    }
    default:
      return undefined;
  }
}

function drumPattern(
  rng: Rng,
  spec: TrackSpec,
  density: number,
  rhythm?: RhythmHint,
): (Trig | undefined)[] {
  const n = spec.length;
  const voice = spec.voice ?? 'perc';
  const k = clamp(Math.round(density * n), 1, n);
  let hits: boolean[];
  const template = templateHits(rng, rhythm, n, voice);
  if (template) {
    hits = template;
    // A few extra hits on busier patterns, never more than the template itself.
    const extra = Math.max(0, k - hits.filter(Boolean).length);
    if (extra > 0 && rhythm !== 'ride') {
      euclid(Math.min(extra, Math.ceil(n / 8)), n, rng.int(0, n - 1)).forEach(
        (h, i) => (hits[i] ||= h),
      );
    }
  } else
    switch (voice) {
      case 'kick':
        hits = euclid(k, n, 0);
        break;
      case 'snare':
      case 'clap':
        if (n % 4 === 0 && n >= 8 && rng.chance(0.7)) {
          hits = Array.from({ length: n }, (_, i) => i === n / 4 || i === (3 * n) / 4);
          if (k > 2) euclid(k - 2, n, rng.int(0, n - 1)).forEach((h, i) => (hits[i] ||= h));
        } else {
          hits = euclid(k, n, rng.int(1, n - 1));
        }
        break;
      case 'ohat':
        // Off-beats.
        hits = euclid(k, n, n > 2 ? -2 : 0);
        break;
      default:
        hits = euclid(k, n, rng.int(0, n - 1));
    }
  const trigs: (Trig | undefined)[] = hits.map((h, i) => (h ? drumTrig(rng, voice, i) : undefined));
  if (rhythm === 'ride') {
    // The ride leans on 2 and 4.
    trigs.forEach((t, i) => {
      if (t) t.vel = i % 8 === 4 ? rng.range(0.85, 1) : rng.range(0.5, 0.7);
    });
  }

  // Ghost notes on the snare and hats.
  if (voice === 'snare' || voice === 'hat' || voice === 'shaker') {
    trigs.forEach((t, i) => {
      if (!t && rng.chance(0.15 * density + 0.03)) {
        trigs[i] = trig(rng.range(0.4, 0.8), 1, { vel: rng.range(0.22, 0.38) });
      }
    });
  }
  // A few hits that only play during fills, in the last quarter.
  if (voice !== 'kick' && n >= 8) {
    const fills = rng.int(1, 3);
    for (let j = 0; j < fills; j++) {
      const i = rng.int(Math.floor((3 * n) / 4), n - 1);
      if (!trigs[i]) {
        trigs[i] = trig(1, 1, { vel: rng.range(0.6, 0.9), cond: { kind: 'fill', not: false } });
      }
    }
  }
  const rolls = voice === 'hat' || voice === 'snare' || voice === 'perc' || voice === 'shaker';
  return decorate(rng, trigs, rng.range(0.1, 0.3), {
    ...(voice === 'kick' ? { anchor: 0 } : {}),
    retrigs: rolls,
  });
}

function bassNote(rng: Rng, index: number, approach: boolean): Trig['note'] {
  if (index % 4 === 0) return { tone: rng.chance(0.75) ? 0 : 2, chord: true, oct: 0 };
  const i = rng.weightedIndex([0.4, 0.25, 0.15, 0.2]);
  const note = { tone: [0, 2, 1, 0][i] as number, chord: true, oct: i === 3 ? 1 : 0 };
  return approach ? { ...note, approach: true } : note;
}

function bassPattern(rng: Rng, n: number, density: number, machine: Machine): (Trig | undefined)[] {
  const maxLen = machine.maxLen ?? 8;
  if (machine.rhythm === 'walking') return walkingBass(rng, n);
  const k = clamp(Math.round(density * n), 1, n);
  const hits =
    machine.rhythm === 'pulse' || machine.rhythm === 'offbeat' || machine.rhythm === 'four'
      ? (templateHits(rng, machine.rhythm, n, 'bass') as boolean[])
      : euclid(k, n, 0);
  if (machine.rhythm === 'offbeat') hits[0] = true;
  const at = hits.flatMap((h, i) => (h ? [i] : []));
  const trigs: (Trig | undefined)[] = new Array(n).fill(undefined);
  at.forEach((i, j) => {
    const next = at[j + 1] ?? n;
    const lastBeforeBar = next >= Math.ceil((i + 1) / 16) * 16;
    const approach = lastBeforeBar && i % 4 !== 0 && rng.chance(0.4);
    const len = Math.max(1, Math.min(maxLen, next - i) * rng.range(0.55, 1));
    trigs[i] = trig(1, len, {
      note: bassNote(rng, i, approach),
      vel: i % 4 === 0 ? rng.range(0.8, 0.95) : rng.range(0.6, 0.8),
    });
  });
  return decorate(rng, trigs, rng.range(0.05, 0.2), { anchor: 0 });
}

/** A note on every beat: root on 1, chord tones on 2 and 3, a step into the next chord on 4. */
function walkingBass(rng: Rng, n: number): (Trig | undefined)[] {
  const trigs: (Trig | undefined)[] = new Array(n).fill(undefined);
  for (let i = 0; i < n; i += 4) {
    const beat = (i / 4) % 4;
    const note =
      beat === 0
        ? { tone: 0, chord: true, oct: 0 }
        : beat === 3
          ? { tone: rng.pick([1, 2]), chord: true, oct: 0, approach: true }
          : { tone: rng.pick([1, 2, 3]), chord: true, oct: rng.chance(0.15) ? 1 : 0 };
    trigs[i] = trig(1, 3.6, {
      note,
      vel: beat === 0 ? rng.range(0.8, 0.92) : rng.range(0.65, 0.82),
    });
  }
  return trigs;
}

/** Some notes slide into the next one, and some are accented: the acid/808 feel. */
function withSlides(rng: Rng, trigs: (Trig | undefined)[], machine: Machine): (Trig | undefined)[] {
  const chance = machine.slide ?? 0;
  if (chance <= 0) return trigs;
  let first = true;
  for (const t of trigs) {
    if (!t) continue;
    if (!first && rng.chance(chance)) t.slide = true;
    if (rng.chance(0.25)) t.vel = Math.max(t.vel, 0.95);
    first = false;
  }
  return trigs;
}

/**
 * Minimal: a short cell of eighth notes on a few scale tones, repeated for
 * the whole track. Against other tracks of other lengths, cells drift apart
 * and back (phasing).
 */
function cellPattern(rng: Rng, n: number): (Trig | undefined)[] {
  const cell = rng.pick([6, 8, 10, 12]);
  const tones = Array.from({ length: cell / 2 }, () => rng.pick([0, 1, 2, 4, 5, 7]));
  const rests = Array.from({ length: cell / 2 }, () => rng.chance(0.2));
  rests[0] = false;
  const trigs: (Trig | undefined)[] = new Array(n).fill(undefined);
  for (let i = 0; i < n; i += 2) {
    const j = ((i % cell) / 2) | 0;
    if (rests[j]) continue;
    trigs[i] = trig(1, 1.8, {
      note: { tone: tones[j] as number, chord: false, oct: 0 },
      vel: j === 0 ? 0.8 : rng.range(0.55, 0.7),
    });
  }
  return trigs;
}

function leadPattern(
  rng: Rng,
  n: number,
  density: number,
  maxLen: number,
  blue: boolean,
): (Trig | undefined)[] {
  const syncopation = rng.range(0.2, 0.9);
  const positions: number[] = [];
  for (let i = 0; i < n; i++) {
    let p = density * (0.35 + 1.3 * beatStrength(i % 16));
    if (i % 2 === 1) p *= syncopation;
    if (i === 0) p = 0.85;
    if (rng.chance(clamp(p))) positions.push(i);
  }
  if (positions.length === 0) positions.push(0);
  const trigs: (Trig | undefined)[] = new Array(n).fill(undefined);
  const answer = rng.pick([-2, -1, 1, 2]);
  let deg = rng.pick([0, 2, 4]);
  let last = 0;
  positions.forEach((i, j) => {
    if (j > 0) {
      let step = CONTOUR[rng.weightedIndex(CONTOUR_WEIGHTS)] as number;
      // After a leap, move back by step in the opposite direction.
      if (Math.abs(last) > 2) step = -Math.sign(last);
      if (deg + step > 7 || deg + step < -5) step = -step;
      deg += step;
      last = step;
    }
    const next = positions[j + 1] ?? n;
    // Second half answers the first, a step or two away.
    const tone = deg + (n >= 16 && i >= n / 2 ? answer : 0);
    const len = Math.max(1, Math.min(maxLen, next - i));
    // Blue notes go on short off-beat notes, which then resolve by a semitone.
    const bend = blue && i % 2 === 1 && len < 4 && rng.chance(0.35);
    trigs[i] = trig(1, len, {
      note: { tone, chord: false, oct: 0, ...(bend ? { blue: true } : {}) },
      vel: clamp(0.55 + 0.3 * beatStrength(i % 16) + rng.range(-0.05, 0.1)),
    });
  });
  return decorate(rng, trigs, rng.range(0.08, 0.25), { anchor: positions[0] as number });
}

type ArpOrder = 'up' | 'down' | 'updown' | 'random' | 'converge';

function arpPattern(rng: Rng, n: number, density: number): (Trig | undefined)[] {
  const rate =
    density > 0.6 ? rng.pick([1, 2]) : density > 0.3 ? rng.pick([2, 2, 3]) : rng.pick([3, 4]);
  const order = rng.pick<ArpOrder>(['up', 'down', 'updown', 'random', 'converge']);
  const size = rng.int(3, 6);
  const random = Array.from({ length: size * 2 }, () => rng.int(0, size - 1));
  const toneAt = (j: number): number => {
    const i = j % size;
    switch (order) {
      case 'up':
        return i;
      case 'down':
        return size - 1 - i;
      case 'updown': {
        const period = Math.max(1, 2 * size - 2);
        const p = j % period;
        return p < size ? p : period - p;
      }
      case 'random':
        return random[j % random.length] as number;
      case 'converge':
        return i % 2 === 0 ? i / 2 : size - 1 - (i - 1) / 2;
    }
  };
  const trigs: (Trig | undefined)[] = new Array(n).fill(undefined);
  let j = 0;
  for (let i = 0; i < n; i += rate) {
    trigs[i] = trig(1, rate * 0.85, {
      note: { tone: toneAt(j++), chord: true, oct: 0 },
      vel: i % 4 === 0 ? rng.range(0.6, 0.75) : rng.range(0.4, 0.6),
    });
  }
  return decorate(rng, trigs, rng.range(0.05, 0.2), { anchor: 0 });
}

function chordPattern(
  rng: Rng,
  n: number,
  density: number,
  rhythm?: RhythmHint,
): (Trig | undefined)[] {
  const k = clamp(Math.round(density * n), 1, n);
  let hits: boolean[];
  let stab = false;
  switch (rhythm) {
    case 'charleston':
      // On 1 and the "and" of 2, sometimes pushing into the next bar.
      hits = Array.from({ length: n }, (_, i) => i % 16 === 0 || i % 16 === 6);
      if (density > 0.5) hits.forEach((_, i) => (hits[i] ||= i % 16 === 14 && rng.chance(0.4)));
      stab = true;
      break;
    case 'offbeat':
    case 'pulse':
      hits = templateHits(rng, rhythm, n, 'chords') as boolean[];
      stab = true;
      break;
    default:
      hits = euclid(k, n, 0);
  }
  const at = hits.flatMap((h, i) => (h ? [i] : []));
  const trigs: (Trig | undefined)[] = new Array(n).fill(undefined);
  at.forEach((i, j) => {
    const next = at[j + 1] ?? n;
    const len = stab ? rng.range(0.8, 1.6) : Math.max(1, (next - i) * rng.range(0.5, 1));
    trigs[i] = trig(1, len, {
      note: { tone: 0, chord: true, oct: 0 },
      vel: rng.range(0.45, 0.7),
    });
  });
  return decorate(rng, trigs, rng.range(0.05, 0.15), { anchor: 0 });
}

function padPattern(rng: Rng, n: number): (Trig | undefined)[] {
  const trigs: (Trig | undefined)[] = new Array(n).fill(undefined);
  const split = n >= 8 && rng.chance(0.4);
  const half = Math.floor(n / 2);
  trigs[0] = trig(1, split ? half : n, { note: { tone: 0, chord: true, oct: 0 }, vel: 0.6 });
  if (split) {
    trigs[half] = trig(rng.range(0.6, 1), n - half, {
      note: { tone: 0, chord: true, oct: 0 },
      vel: 0.5,
    });
  }
  return trigs;
}

/** A line a section asks its featured track for: sung, or improvised. */
export type MelodyKind = 'voice' | 'solo';

/**
 * A melody four bars long for the track a section puts forward.
 *
 * - `voice`: a sung line. One bar's motif of a few long notes, said again a
 *   step away, answered by a contrasting bar, then said once more and
 *   brought home on a chord tone, with room to breathe between the bars.
 * - `solo`: an improvised line. Runs of eighths and sixteenths that climb to
 *   a peak in the third bar, with wider leaps, turns and rests between the
 *   phrases, and a long last note.
 *
 * Both are written on the track's own steps, so the harmony keeper still
 * decides every pitch.
 */
export function writeMelody(
  rng: Rng,
  spec: TrackSpec,
  machine: Machine | undefined,
  kind: MelodyKind,
  density: number,
): (Trig | undefined)[] {
  const n = MAX_TRACK_LENGTH;
  const maxLen = machine?.maxLen ?? 6;
  const blue = !!machine?.blueNotes;
  if (spec.role === 'drum') return drumSolo(rng, spec, n);
  const chordal = spec.role !== 'lead';
  const trigs: (Trig | undefined)[] = new Array(n).fill(undefined);
  const put = (i: number, tone: number, len: number, vel: number, extra: Partial<Trig> = {}) => {
    if (i < 0 || i >= n) return;
    trigs[i] = trig(1, Math.max(1, len), {
      // Chordal parts (arps, bass, chords) keep to chord tones; a lead moves by scale steps.
      note: chordal
        ? { tone: ((tone % 6) + 6) % 6, chord: true, oct: tone >= 6 ? 1 : 0 }
        : { tone, chord: false, oct: 0 },
      vel: clamp(vel),
      ...extra,
    });
  };

  if (kind === 'voice') {
    // The motif: three to five notes in one bar, mostly long, starting on or just after the beat.
    const count = clamp(Math.round(3 + 2 * density + rng.range(-0.5, 0.5)), 3, 5);
    const starts = rng.pick([
      [0, 6, 8, 12],
      [2, 4, 8, 12],
      [0, 4, 10, 12],
      [0, 3, 6, 10],
      [4, 6, 8, 14],
    ]);
    const at = [...starts, 14].slice(0, count).sort((a, b) => a - b);
    let deg = rng.pick([0, 2, 4]);
    const motif = at.map((pos, j) => {
      if (j > 0) deg += rng.pick([1, 1, -1, -1, 2, -2]);
      deg = clamp(deg, -3, 7);
      return { pos, tone: deg };
    });
    const sing = (bar: number, shift: number, cadence: boolean) => {
      motif.forEach((m, j) => {
        const next = motif[j + 1]?.pos ?? 16;
        const last = j === motif.length - 1;
        const len = last
          ? cadence
            ? 16 - m.pos + 4
            : Math.min(maxLen + 2, 16 - m.pos - 2)
          : Math.min(maxLen + 2, next - m.pos);
        const vel = 0.62 + 0.2 * beatStrength(m.pos % 16) + rng.range(-0.04, 0.06);
        const bend = blue && m.pos % 2 === 1 && len < 4 && rng.chance(0.3);
        put(bar * 16 + m.pos, cadence && last ? 0 : m.tone + shift, len, vel, {
          ...(bend && !chordal
            ? { note: { tone: m.tone + shift, chord: false, oct: 0, blue: true } }
            : {}),
        });
      });
    };
    const shift = rng.pick([1, 2, -1, 2]);
    sing(0, 0, false);
    sing(1, shift, false);
    // The answer: other rhythm, moving the other way, ending open.
    const answerAt = rng.pick([
      [0, 4, 8],
      [2, 6, 10],
      [0, 6, 12],
    ]);
    let a = (motif[motif.length - 1]?.tone ?? 2) + shift;
    answerAt.forEach((pos, j) => {
      a = clamp(a + (j === 0 ? 2 : rng.pick([-1, -1, -2, 1])), -3, 8);
      put(32 + pos, a, Math.min(maxLen + 2, (answerAt[j + 1] ?? 16) - pos), 0.7);
    });
    sing(3, 0, true);
    return trigs;
  }

  // Solo: phrases of runs with rests between them, climbing to bar three.
  const busy = clamp(0.45 + 0.5 * density);
  let deg = rng.pick([0, 2, 4]);
  let i = rng.pick([0, 2]);
  let dir = 1;
  while (i < n - 6) {
    const bar = Math.floor(i / 16);
    // How long this phrase runs before the player breathes.
    const run = rng.int(3, bar === 2 ? 9 : 6);
    const fast = rng.chance(bar === 2 ? 0.6 * busy : 0.3 * busy);
    for (let k = 0; k < run && i < n - 4; k++) {
      const stepLen = fast ? 1 : rng.pick([2, 2, 2, 3, 4]);
      // Mostly steps along the run's direction; now and then a leap, then back by step.
      const leap = rng.chance(0.18);
      const move = leap ? dir * rng.pick([3, 4, 5]) : dir * rng.pick([1, 1, 1, 2]);
      deg += move;
      const top = bar === 2 ? 9 : 7;
      if (deg > top || deg < -4 || leap) dir = -dir;
      deg = clamp(deg, -4, top);
      const last = k === run - 1;
      const len = last ? Math.min(maxLen, stepLen + rng.int(1, 3)) : stepLen;
      const vel =
        0.6 + 0.22 * beatStrength(i % 16) + (bar === 2 ? 0.08 : 0) + rng.range(-0.05, 0.08);
      const bend = blue && !chordal && i % 2 === 1 && len < 3 && rng.chance(0.3);
      put(i, deg, len, vel, {
        ...(bend ? { note: { tone: deg, chord: false, oct: 0, blue: true } } : {}),
        ...(fast && rng.chance(0.12) ? { retrig: { count: 2, rate: 0.5, curve: 0.3 } } : {}),
      });
      i += last ? len : stepLen;
    }
    // A breath: an eighth to half a bar.
    i += rng.pick([2, 2, 4, 4, 6]);
    if (rng.chance(0.4)) dir = -dir;
  }
  // The last note: long, on the root.
  const end = n - rng.pick([6, 8]);
  for (let k = end; k < n; k++) trigs[k] = undefined;
  put(end, 0, 6, 0.8);
  const first = trigs.findIndex(Boolean);
  if (first < 0) put(0, 0, 4, 0.8);
  return trigs;
}

/** A drum's solo: its busiest pattern over four bars, with rolls, building to the last bar. */
function drumSolo(rng: Rng, spec: TrackSpec, n: number): (Trig | undefined)[] {
  const voice = spec.voice ?? 'perc';
  const trigs: (Trig | undefined)[] = new Array(n).fill(undefined);
  for (let i = 0; i < n; i++) {
    const bar = Math.floor(i / 16);
    const p = (0.3 + 0.12 * bar) * (0.5 + beatStrength(i % 16)) + (i % 2 === 1 ? 0.08 * bar : 0);
    if (i % 16 !== 0 && !rng.chance(clamp(p))) continue;
    const t = drumTrig(rng, voice, i);
    if (rng.chance(0.12 + 0.08 * bar)) t.retrig = randomRetrig(rng);
    trigs[i] = t;
  }
  return trigs;
}
