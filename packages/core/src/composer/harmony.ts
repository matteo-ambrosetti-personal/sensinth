import type { HarmonyGenes } from '../genome/genome';
import { lerp, mod } from '../math';
import { Rng } from '../random';
import type { ChordDef, ChordForm, Palette } from '../styles/schema';
import { chordSymbol, type Chord } from '../theory/chords';
import { pitchClassName } from '../theory/notes';
import { Scale, byBrightness, type ModeId } from '../theory/scales';

/** How unstable each scale degree's chord sounds: I is home, V and vii pull hardest. */
const DEGREE_TENSION = [0, 0.5, 0.35, 0.45, 0.8, 0.25, 0.95];

/** Chords a progression may start from, most common first: I, vi, IV, V, ii, vii, iii. */
const START_DEGREES = [0, 5, 3, 4, 1, 6, 2];

/** Chords in a progression that goes round. */
const PROGRESSION_CHORDS = 4;
/** Takes written before the best one is kept. */
const PROGRESSION_TRIES = 6;
/** How far tension must move to bend the progression playing. */
const BEND_TENSION = 0.3;

/** What harmony reads from the sensors, each 0..1. */
export interface HarmonyInputs {
  tension: number;
  brightness: number;
  texture: number;
  color: number;
}

/**
 * Owns key, mode and chord progression. Every decision is made at a
 * structural boundary (chord change, phrase, section) so harmony moves at the
 * speed of the music, never at the speed of sensor noise.
 *
 * Two kinds of palettes:
 * - **diatonic**: chords are stacked on degrees of one key and mode; the
 *   genome chooses the modes to move between and biases the progression;
 * - **chord scales** (blues, jazz): every chord is the tonic chord of its own
 *   local scale (I7 over mixolydian, ii∅ over locrian, …) and follows a form
 *   such as a 12-bar blues. While a chord plays, `scale` is its local scale,
 *   so every note still belongs to the scale in effect.
 */
export class Harmony {
  /** The key's root pitch class. */
  root: number;
  mode: ModeId;
  scale: Scale;
  chord: Chord;
  next: Chord;
  private modes: ModeId[];
  private bias: readonly number[];
  private colorAtKeyChange: number;
  private forms: ChordForm[] = [];
  private form: ChordForm | undefined;
  private formIndex = 0;
  private local: ChordDef | undefined;
  private nextLocal: ChordDef | undefined;
  /** The progression going round, as scale degrees; empty when chords are chosen one by one. */
  private loop: number[] = [];
  private loopIndex = 0;
  /** Tension when the progression was last written or bent. */
  private tensionAtLoop = 0.5;
  /** It has bent once already. */
  private bent = false;

  constructor(
    private palette: Palette,
    private rng: Rng,
    genes: HarmonyGenes,
    inputs: Readonly<HarmonyInputs>,
    root: number,
  ) {
    this.root = mod(Math.round(root), 12);
    this.modes = byBrightness(genes.modes.length > 0 ? genes.modes : palette.modes);
    this.bias = genes.progressionBias;
    this.colorAtKeyChange = inputs.color;
    this.mode = this.modeFor(inputs.brightness, undefined);
    this.scale = new Scale(this.root, this.mode);
    this.chord = { degree: 0, size: this.sizeFor(inputs) };
    this.next = this.chord;
    if (palette.chordScales) {
      this.forms = this.formsFor(genes);
      this.startForm(inputs);
    } else {
      this.next = this.chooseNext(this.chord, inputs, false);
    }
  }

  /** The key, e.g. "C Dorian" or "C blues". */
  get keyName(): string {
    const cs = this.palette.chordScales;
    return cs ? `${pitchClassName(this.root)} ${cs.keyLabel}` : this.scale.name;
  }

  /** Roman numeral and chord name, e.g. `{ roman: 'IV7', name: 'F7' }`. */
  get chordLabel(): { roman: string; name: string } {
    const sym = chordSymbol(this.scale, this.chord);
    return this.local ? { roman: this.local.id, name: sym.name } : sym;
  }

  /** Pitch class of the next chord's root. */
  get nextRoot(): number {
    if (this.nextLocal) return mod(this.root + this.nextLocal.root, 12);
    return mod(this.scale.degreeToMidi(this.next.degree), 12);
  }

  /** True when the next chord differs from the one playing. */
  get chordMoves(): boolean {
    if (this.local && this.nextLocal) return this.local.id !== this.nextLocal.id;
    return this.next.degree !== this.chord.degree;
  }

  /**
   * Starts a fresh random stream. Deterministic mode reseeds before every
   * chord, so a choice that drew more or fewer numbers (a substitution taken
   * or not) never shifts the chords after it.
   */
  reseed(seed: number): void {
    this.rng = new Rng(seed);
  }

  /**
   * Starts again from another chord: a position of the form (blues, jazz),
   * or a scale degree's chord, by `position` through I, vi, IV, V, ii, vii, iii.
   */
  startAt(position: number, inputs: Readonly<HarmonyInputs>): void {
    if (this.palette.chordScales) {
      this.form = this.formFor(inputs.brightness);
      const length = Math.max(1, this.form?.sequence.length ?? 1);
      this.formIndex = mod(position, length);
      this.local = this.chordAt(this.formIndex, inputs);
      this.nextLocal = this.chordAt((this.formIndex + 1) % length, inputs);
      this.applyLocal(inputs);
      return;
    }
    const degrees = START_DEGREES.filter((d) => d in this.palette.progression);
    const degree = degrees[mod(position, Math.max(1, degrees.length))] ?? 0;
    this.chord = { degree, size: this.sizeFor(inputs) };
    this.next = this.chooseNext(this.chord, inputs, false, true);
  }

  /** New genome: new modes or forms to choose from and a new progression bias. */
  setGenes(palette: Palette, genes: HarmonyGenes, inputs: Readonly<HarmonyInputs>): void {
    const wasChordScales = !!this.palette.chordScales;
    this.palette = palette;
    this.modes = byBrightness(genes.modes.length > 0 ? genes.modes : palette.modes);
    this.bias = genes.progressionBias;
    if (palette.chordScales) {
      this.forms = this.formsFor(genes);
      if (!wasChordScales || !this.form || !this.forms.includes(this.form)) this.startForm(inputs);
      return;
    }
    this.forms = [];
    this.form = undefined;
    this.local = undefined;
    this.nextLocal = undefined;
    const mode = this.modeFor(
      inputs.brightness,
      this.modes.includes(this.mode) ? this.mode : undefined,
    );
    if (mode !== this.mode || wasChordScales) {
      this.mode = mode;
      this.scale = new Scale(this.root, mode);
      if (wasChordScales) {
        this.chord = { degree: 0, size: this.sizeFor(inputs) };
        this.next = this.chooseNext(this.chord, inputs, false);
      }
    }
  }

  /** The progression going round, as scale degrees (empty for forms, which loop on their own). */
  get progression(): readonly number[] {
    return this.loop;
  }

  /**
   * Starts a progression that goes round until the next call: the one given
   * (a theme coming back to its own chords), or a new one. Chords that come
   * back are what lets an ear settle; chosen one at a time they wander.
   */
  startProgression(
    degrees: readonly number[] | undefined,
    inputs: Readonly<HarmonyInputs>,
    /** Start a new one on the home chord. */
    home = false,
  ): void {
    this.loop = [];
    if (this.palette.chordScales) return;
    const known = degrees?.filter((d) => d in this.palette.progression) ?? [];
    this.loop = known.length > 1 ? known : this.writeProgression(inputs, home);
    this.loopIndex = 0;
    this.tensionAtLoop = inputs.tension;
    this.bent = false;
    this.chord = { degree: this.loop[0] ?? 0, size: this.sizeFor(inputs) };
    this.next = { degree: this.loop[1] ?? 0, size: this.chord.size };
  }

  /** Four chords that move, start at home more often than not, and lead back to the first. */
  private writeProgression(inputs: Readonly<HarmonyInputs>, home: boolean): number[] {
    const starts = START_DEGREES.slice(0, 4).filter((d) => d in this.palette.progression);
    const first =
      home || starts.length < 2 || this.rng.chance(0.75 - 0.4 * inputs.tension)
        ? 0
        : this.rng.pick(starts.slice(1));
    let best: number[] = [];
    let bestScore = -Infinity;
    for (let tries = 0; tries < PROGRESSION_TRIES; tries++) {
      const out = [first];
      let chord: Chord = { degree: first, size: 3 };
      while (out.length < PROGRESSION_CHORDS) {
        chord = this.chooseNext(chord, inputs, false, true);
        out.push(chord.degree);
      }
      const last = out[out.length - 1] as number;
      const back = this.palette.progression[last]?.[first] ?? 0;
      const score =
        new Set(out).size +
        (last === first ? -2 : 0) +
        (back > 0 ? 1.5 : 0) -
        2 * out.filter((d) => this.isDiminished(d)).length * (1 - inputs.tension);
      if (score > bestScore) [best, bestScore] = [out, score];
    }
    return best;
  }

  /** Moves to a new key and starts again from its tonic chord (or the top of the form). */
  setRoot(root: number, inputs: Readonly<HarmonyInputs>): void {
    this.root = mod(Math.round(root), 12);
    this.colorAtKeyChange = inputs.color;
    if (this.palette.chordScales) {
      this.startForm(inputs);
      return;
    }
    this.scale = new Scale(this.root, this.mode);
    this.chord = { degree: 0, size: this.sizeFor(inputs) };
    this.next = this.chooseNext(this.chord, inputs, false);
  }

  /** Comes home: the tonic chord (the top of the form), for the last chord of a piece. */
  home(inputs: Readonly<HarmonyInputs>): void {
    if (this.palette.chordScales) {
      this.startForm(inputs);
      return;
    }
    this.chord = { degree: 0, size: this.sizeFor(inputs) };
    this.next = this.chord;
  }

  /**
   * At phrase starts a progression bends when `tension` has moved far: its
   * second half is written again and the first half stays, once at most. Without one, the
   * mode may follow `brightness` (with hysteresis); with one it waits for the
   * next section, so the tune stays in one mode. Forms keep going.
   */
  onPhraseStart(inputs: Readonly<HarmonyInputs>): void {
    if (this.palette.chordScales) return;
    if (this.loop.length > 0) {
      if (
        !this.bent &&
        this.loopIndex === 0 &&
        Math.abs(inputs.tension - this.tensionAtLoop) > BEND_TENSION
      ) {
        this.bent = true;
        const half = Math.ceil(this.loop.length / 2);
        const fresh = this.loop.slice(0, half);
        let chord: Chord = { degree: fresh[half - 1] ?? 0, size: 3 };
        while (fresh.length < this.loop.length) {
          chord = this.chooseNext(chord, inputs, false, true);
          fresh.push(chord.degree);
        }
        this.loop = fresh;
        this.next = { ...this.next, degree: fresh[1 % fresh.length] ?? 0 };
      }
      return;
    }
    const mode = this.modeFor(inputs.brightness, this.mode);
    if (mode !== this.mode) {
      this.mode = mode;
      this.scale = new Scale(this.root, mode);
    }
  }

  /**
   * At section starts the key may modulate one step around the circle of
   * fifths, but only if `color` has moved far since the last key change. A
   * form starts again from its first chord, picked anew by `brightness`.
   */
  onSectionStart(inputs: Readonly<HarmonyInputs>): void {
    const delta = inputs.color - this.colorAtKeyChange;
    if (Math.abs(delta) > 0.3) {
      this.root = mod(this.root + (delta > 0 ? 7 : 5), 12);
      this.colorAtKeyChange = inputs.color;
      if (!this.palette.chordScales) this.scale = new Scale(this.root, this.mode);
    }
    if (this.palette.chordScales) {
      this.form = this.formFor(inputs.brightness);
      // The next `advance` lands on the form's first chord.
      this.formIndex = -1;
      this.nextLocal = this.chordAt(0, inputs);
    }
  }

  /**
   * Moves to the next chord and plans the one after it. With `move`, the
   * chord after it is never the same chord again when the progression offers
   * another (loops use this, so every chord change is heard).
   */
  advance(inputs: Readonly<HarmonyInputs>, nextStartsPhrase: boolean, move = false): void {
    if (this.form) {
      const length = this.form.sequence.length;
      this.formIndex = (this.formIndex + 1) % length;
      this.local = this.nextLocal ?? this.chordAt(this.formIndex, inputs);
      this.nextLocal = this.chordAt((this.formIndex + 1) % length, inputs);
      this.applyLocal(inputs);
      return;
    }
    if (this.loop.length > 0) {
      const n = this.loop.length;
      this.loopIndex = (this.loopIndex + 1) % n;
      // Chords gain or lose a note as the progression comes round, not in the middle of it.
      const size = this.loopIndex === 0 ? this.sizeFor(inputs) : this.chord.size;
      this.chord = { degree: this.loop[this.loopIndex] ?? 0, size };
      this.next = { degree: this.loop[(this.loopIndex + 1) % n] ?? 0, size };
      return;
    }
    this.chord = { ...this.next, size: this.sizeFor(inputs) };
    this.next = this.chooseNext(this.chord, inputs, nextStartsPhrase, move);
  }

  private formsFor(genes: HarmonyGenes): ChordForm[] {
    const all = this.palette.chordScales?.forms ?? [];
    const chosen = all.filter((f) => genes.forms.includes(f.id));
    return [...(chosen.length > 0 ? chosen : all)].sort((a, b) => a.brightness - b.brightness);
  }

  private formFor(brightness: number): ChordForm | undefined {
    let best = this.forms[0];
    for (const f of this.forms) {
      if (Math.abs(f.brightness - brightness) < Math.abs((best?.brightness ?? 0) - brightness)) {
        best = f;
      }
    }
    return best;
  }

  private startForm(inputs: Readonly<HarmonyInputs>): void {
    this.form = this.formFor(inputs.brightness);
    this.formIndex = 0;
    this.local = this.chordAt(0, inputs);
    this.nextLocal = this.chordAt(1 % Math.max(1, this.form?.sequence.length ?? 1), inputs);
    this.applyLocal(inputs);
  }

  /** The chord at a position of the form, sometimes swapped for a substitute when tension is high. */
  private chordAt(index: number, inputs: Readonly<HarmonyInputs>): ChordDef | undefined {
    const cs = this.palette.chordScales;
    const id = this.form?.sequence[index];
    if (!cs || id === undefined) return undefined;
    const subs = cs.substitutions?.[id];
    const pick =
      subs && subs.length > 0 && this.rng.chance(inputs.tension * 0.5) ? this.rng.pick(subs) : id;
    return cs.chords.find((c) => c.id === pick) ?? cs.chords.find((c) => c.id === id);
  }

  private applyLocal(inputs: Readonly<HarmonyInputs>): void {
    const local = this.local;
    if (!local) return;
    this.mode = local.mode;
    this.scale = new Scale(mod(this.root + local.root, 12), local.mode);
    this.chord = { degree: 0, size: this.sizeFor(inputs) };
    this.next = { degree: 0, size: this.chord.size };
  }

  private chooseNext(
    from: Chord,
    inputs: Readonly<HarmonyInputs>,
    startsPhrase: boolean,
    move = false,
  ): Chord {
    const size = this.sizeFor(inputs);
    // Phrases tend to start at home when tension is low.
    if (
      startsPhrase &&
      this.rng.chance((1 - inputs.tension) * 0.6) &&
      !(move && from.degree === 0)
    ) {
      return { degree: 0, size };
    }
    const row = this.palette.progression[from.degree] ?? { 0: 1 };
    const all = Object.keys(row).map(Number);
    const others = all.filter((d) => d !== from.degree && (row[d] ?? 0) > 0);
    const degrees = move && others.length > 0 ? others : all;
    const weights = degrees.map((d) => {
      const w = (row[d] ?? 0) * (this.bias[d] ?? 1);
      // Tension above 0.5 favors unstable chords, below 0.5 favors stable ones.
      const bias = 1 + 2.5 * ((DEGREE_TENSION[d] ?? 0.5) - 0.5) * (inputs.tension - 0.5) * 2;
      // Diminished chords are rare spice, used mostly when tension is high.
      const dim = this.isDiminished(d) ? 0.15 + 0.85 * inputs.tension : 1;
      return w * Math.max(0.1, bias) * dim;
    });
    const degree = degrees[this.rng.weightedIndex(weights)] ?? 0;
    return { degree, size };
  }

  private isDiminished(degree: number): boolean {
    const root = this.scale.degreeToMidi(degree);
    return (
      this.scale.degreeToMidi(degree + 2) - root === 3 &&
      this.scale.degreeToMidi(degree + 4) - root === 6
    );
  }

  private sizeFor(inputs: Readonly<HarmonyInputs>): number {
    const [min, max] = this.palette.chordSize;
    return Math.round(lerp(min, max, Math.min(1, inputs.tension * 0.6 + inputs.texture * 0.4)));
  }

  private modeFor(brightness: number, current: ModeId | undefined): ModeId {
    const n = this.modes.length;
    const target = brightness * (n - 1);
    if (current !== undefined) {
      const idx = this.modes.indexOf(current);
      if (idx >= 0 && Math.abs(target - idx) <= 0.75) return current;
    }
    return this.modes[Math.min(n - 1, Math.max(0, Math.round(target)))] as ModeId;
  }
}
