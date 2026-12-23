import type { NoteEvent } from './clock/events';
import { STEPS_PER_BAR, STEPS_PER_BEAT } from './clock/grid';
import { Harmony, type HarmonyInputs } from './composer/harmony';
import {
  DEFAULT_MAX_SECONDS,
  DEFAULT_MIN_SECONDS,
  FINAL_BARS,
  SECTION_DIAL,
  arrange,
  chooseSection,
  partOf,
  pickFeatured,
  pickSoloist,
  planBars,
  sectionBars,
  sectionLabel,
  type Arrangement,
  type ChosenBy,
  type FormOptions,
  type FormView,
  type SectionKind,
  type SectionView,
} from './form/form';
import { PieceRecorder, type PieceLog, type SensorMark } from './form/log';
import { FX_IDS, FX_INFO, type FxId } from './fx/effects';
import { genomeDistance, type KeyState, type TrackDistance } from './genome/distance';
import { evolveGenome } from './genome/evolve';
import { Fingerprinter, fingerprintChange, jitterOf, type Fingerprint } from './genome/fingerprint';
import {
  buildGenome,
  cloneGenome,
  firstChain,
  fxTriggers,
  nextChain,
  type FxTrigger,
  type Genome,
} from './genome/genome';
import { mutatePhrase } from './genome/mutate';
import {
  MACROS,
  MACRO_INFO,
  defaultMacros,
  type MacroId,
  type Macros,
  type Triggers,
} from './mapping/macros';
import {
  MACRO_AREA,
  destArea,
  domainOf,
  domainsOf,
  partitionAreas,
  owns,
  type Area,
  type Domain,
  type Partition,
  type PartitionLevel,
} from './mapping/partition';
import { Router } from './mapping/router';
import { DEFAULT_MAPPING, mergeRules } from './mapping/rules';
import { clamp, lerp, mod } from './math';
import {
  ModMatrix,
  globalDest,
  macroSource,
  parseSensorSource,
  sensorSource,
  trackDest,
  type RouteView,
} from './mod/matrix';
import { TRACK_PARAMS, type GlobalParams, type TrackParams } from './mod/params';
import { Rng, hashInts } from './random';
import {
  EditTracker,
  editsVersion,
  type EditView,
  type RepeatMode,
  type SensorMode,
  type SensorZones,
} from './seeded/edits';
import {
  KEY_CODES,
  LEVELS,
  describeEffect,
  effectTargets,
  keyName,
  sensorEffect,
} from './seeded/effects';
import { InputModel } from './seeded/inputs';
import { InputMapper, type InputMap } from './seeded/mapping';
import {
  DEFAULT_LOOP_BARS,
  baseSong,
  buildSong,
  evolveBase,
  generationBars,
  type Song,
  type SongSpec,
} from './seeded/song';
import { writeMelody } from './seq/generate';
import { Realizer, type HarmonyContext } from './seq/realize';
import { TrackRunner, type FiredTrig } from './seq/runner';
import {
  MAX_TRACK_LENGTH,
  cloneTrig,
  type TrackRole,
  type TrackSpec,
  type Trig,
} from './seq/types';
import { SensorHub, type ChannelState } from './sensors/hub';
import { groupOf, type SensorDescriptor, type SensorEvent, type Timescale } from './sensors/types';
import { driftOf, type FxConfig, type Machine, type Style } from './styles/schema';
import type { Chord } from './theory/chords';
import { noteName } from './theory/notes';
import type { ModeId, Scale } from './theory/scales';

export interface EngineOptions {
  style: Style;
  /** Salt for the hash chain; the sensors decide everything else. */
  seed?: number;
  /** Shared sensor hub; a new one is created if omitted. */
  hub?: SensorHub;
  /** Key (pitch class 0..11) to start in, e.g. from the current place. */
  keyRoot?: number;
  /** Deterministic mode: a looping song the inputs edit (see `DeterministicOptions`). */
  deterministic?: DeterministicOptions;
  /**
   * Plays a whole piece instead of going on for ever: an intro, sections the
   * sensors choose between (riff, voice, solo, break), an outro and a last
   * chord, three to five minutes in all. Not used in deterministic mode.
   */
  form?: FormOptions;
}

/**
 * Deterministic mode. The seed writes a song that loops for as long as no
 * input changes. Every input has one fixed effect on it (each key its own),
 * and a change turns the song into a new version at the next bar line,
 * which then loops in turn. Several changes combine. It plays with no
 * sensor at all.
 */
export interface DeterministicOptions {
  seed: number;
  /** Sensor-clock seconds at which step 0 starts (default 0). */
  origin?: number;
  /** Seconds behind the music at which inputs are read, so every reading has arrived (default 0.2). */
  inputDelay?: number;
  /** Bars in the loop (default 8). */
  loopBars?: number;
  /** What pressing the same input again does (default `toggle`). */
  repeat?: RepeatMode;
  /** How continuous sensors act (default `zones`). */
  sensors?: SensorMode;
  /** False keeps the seed's instruments: no input swaps or adds one (default true). */
  instruments?: boolean;
  /** Your own effect and repeat for any input (see `INPUT_ROWS`). */
  mapping?: InputMap;
  /**
   * The song evolves a little every generation (whole loops, at least 16
   * bars), the same way every time for the same seed (default false: the
   * loop stays exact until an input changes it).
   */
  evolve?: boolean;
}

/** The song deterministic mode is playing. */
export interface SongView {
  /** A short id of the edits in effect (and the generation); `base` with none. */
  version: string;
  /** Bar within the loop, from 0. */
  loopBar: number;
  loopBars: number;
  edits: readonly EditView[];
  /** Inputs that changed something which lands at the next bar line. */
  pending: readonly PendingEdit[];
  /** Every continuous sensor's zones, for the zone meters. */
  sensors: readonly SensorZones[];
  /** Tracks the edits muted. */
  muted: readonly string[];
  /** Evolve on: the generation playing, from 0, and bars per generation. */
  evolve?: { generation: number; bars: number };
}

/** An edit waiting for the next bar line. */
export interface PendingEdit extends EditView {
  /** Its count now in effect: 0 for an edit that is new, `count` 0 for one being undone. */
  was: number;
  /** The bar (from the start of the piece) it lands on. */
  atBar: number;
}

/** Why the pattern was last rewritten. */
export type RebuildReason = 'start' | 'section' | 'scene' | 'style' | 'resume' | 'edit' | 'evolve';

export interface EngineSnapshot {
  step: number;
  bar: number;
  beat: number;
  styleId: string;
  keyName: string;
  mode: ModeId;
  chord: Chord;
  chordRoman: string;
  chordName: string;
  macros: Readonly<Macros>;
  /** No live sensor: no music until one is on. */
  waiting: boolean;
  /** Sections since the music started. */
  section: number;
  /** Phrase within the section, from 0. */
  phrase: number;
  /** Short hex id of the current genome. */
  genome: string;
  /** The seed, in deterministic mode. */
  seed?: number;
}

export interface TrackView {
  slot: string;
  role: TrackRole;
  machine: string;
  label: string;
  voice?: string;
  /** The palette slot it fills: what the track is, whatever its slot id. */
  option?: number;
  length: number;
  scale: number;
  /** A copy of the pattern; `version` changes whenever it does. */
  trigs: readonly (Trig | undefined)[];
  /** Changes whenever any pattern is rewritten, mutated or evolves. */
  version: number;
  /** Step reached on the latest tick, −1 before the first. */
  position: number;
  loop: number;
  /** Values on the latest tick (base or p-lock, plus modulation). */
  params: Readonly<TrackParams>;
  base: Readonly<TrackParams>;
  /** Velocity of the trig played on the latest tick, 0 if none. */
  fired: number;
  /** The arrangement rests it in this bar (it comes back with another section). */
  resting?: boolean;
  /** The section puts it forward: the riff's instrument, the voice, the soloist. */
  featured?: boolean;
}

export interface EngineView {
  snapshot: EngineSnapshot;
  tracks: TrackView[];
  routes: RouteView[];
  globals: Readonly<GlobalParams>;
  /** Swing in effect, 0.5 straight .. 0.66. */
  swing: number;
  rebuild: { reason: RebuildReason; channel?: string; step: number };
  /** Where the key came from. */
  keySource: 'place' | 'sensors' | 'colour' | 'seed';
  /** Changes made at the latest phrase start. */
  mutations: readonly string[];
  /** Which effect each sensor's events fire. */
  fxTriggers: readonly FxTrigger[];
  /** Deterministic mode: the song version, its loop and its edits. */
  song?: SongView;
  /** Which source and channel controls which areas. */
  partition: PartitionView;
  /** How far the music has moved from where it started. */
  drift: DriftView;
  /** Where the piece is in its form, when it has one (see `EngineOptions.form`). */
  form?: FormView;
  /** What sensors did on this very step: an effect fired, an accent, a new scene, a section chosen. */
  news: readonly SensorNews[];
}

/** Something a sensor just did, for the screen to say. */
export interface SensorNews {
  channelId: string;
  /** The sensor's name. */
  sensor: string;
  what: SensorMark['what'];
  /** What it did: "Stutter", "Accent", "New scene", "Solo: Tenor sax". */
  text: string;
}

/** The partition as the app shows it. */
export interface PartitionView {
  level: PartitionLevel;
  groups: {
    group: string;
    areas: readonly Area[];
    channels: { id: string; label: string; areas: readonly Area[] }[];
  }[];
}

/** How far the music has come from where it started (the first genome, or the seed's song). */
export interface DriftView {
  /** Bars since the start it is measured from. */
  bar: number;
  /** 0 where it started .. 1 nothing in common. */
  total: number;
  harmony: number;
  tracks: readonly TrackDistance[];
  /** `total` at every bar so far (the latest 512). */
  history: readonly number[];
  /** Bars where the pattern was rewritten, and why. */
  marks: readonly { bar: number; reason: RebuildReason }[];
}

const DEFAULT_INPUT_DELAY = 0.2;
/** Bars of drift history kept. */
const DRIFT_HISTORY = 512;
/** How far one evolution goes: a section going by (scaled by variation), a scene, a resume. */
const EVOLVE_SECTION = 0.2;
const EVOLVE_SCENE = 0.65;
const EVOLVE_RESUME = 0.5;
/**
 * Triggered effects answer the first event at once and then get used to it:
 * after each one the mix rests, and an effect that keeps firing waits twice
 * as long every time, up to 40 s, until it has been quiet for a while. All in
 * seconds: an ear does not tire faster at a faster tempo.
 */
const FX_GAP = 8;
/** The effects lane, which nobody asked for, waits longer after any effect. */
const FX_LANE_GAP = 24;
const FX_WEAR_REST = 5;
const FX_WEAR_MAX = 3;
/** Quiet seconds that take one level of wear off an effect. */
const FX_WEAR_FADE = 40;
/** Bars after which a track's breathing pattern comes round. */
const BREATH_BARS = 8;
/** Bars (1 = plays) for a melodic track in front, and for one behind. */
const BREATHS_FRONT = ['11111110', '11101110', '11111100'];
const BREATHS_BACK = ['11110000', '00001111', '11001100', '11101100'];
/** How far a register dial must move to shift a tune at the next phrase, and before it. */
const REGISTER_MOVE = 0.1;
const REGISTER_JUMP = 0.25;
/** Styles whose tracks drift in phase on purpose (Minimal) are not lined up at phrases. */
const PHASE_DRIFT = 2;
/** Lowest trig probability param of a tune: 0.5 plays every note written as sure. */
const TUNE_PROB_FLOOR = 0.5;
/** How much of a parameter lock's distance from the track's own value is played. */
const LOCK_DEPTH: Partial<Record<keyof TrackParams, number>> = {
  tune: 0.35,
  cutoff: 0.5,
  reso: 0.4,
  decay: 0.6,
};
/** Steps an effect may wait for its turn before it is dropped. */
const FX_WAIT = 4;

/** Sections of a piece counted in whole blues choruses when the style's own sections are. */
const CHORUS_BARS = 12;
/** Evolution rates of a piece's sections: a theme coming back, a new voice, a solo over the riff. */
const FORM_RETURN = 0.1;
const FORM_NEW_VOICE = 0.45;
/** A new scene inside a piece: a clear turn, with the theme still in it. */
const FORM_SCENE = 0.4;
const FORM_BACKING = 0.05;
/** What a fired effect, an accent and a fill are worth in a sensor's record. */
const CREDIT_FX_STEP = 0.5;
const CREDIT_ACCENT = 1;
const CREDIT_FILL = 2;
/** What a dial far from its rest is worth, per step, shared by the sensors driving it. */
const CREDIT_DIAL = 0.5;
/**
 * A sensor that holds still only sets a value; one that moves plays. What a
 * link holds counts a little, what it changes from one step to the next
 * counts for much more.
 */
const CREDIT_HELD = 0.2;
const CREDIT_MOVED = 8;

/** The piece playing: its plan, its sections so far and their themes. */
interface FormState {
  minSeconds: number;
  maxSeconds: number;
  piece: number;
  /** Bars the piece plans to last, the last chord included. */
  totalBars: number;
  /** The bar playing, from 0. */
  bar: number;
  barSeconds: number;
  sections: SectionView[];
  kinds: SectionKind[];
  arrangement: Arrangement | undefined;
  /** The genomes the riff and the voice come back to. */
  themes: { riff?: Genome; voice?: Genome };
  /** The chords of the piece: the band's, and the voice's own. They outlast a new scene. */
  chords: { band?: readonly number[]; voice?: readonly number[] };
  /** Slots that have taken a solo. */
  soloists: string[];
  /** Slots whose melody a section wrote: phrase mutations leave them alone. */
  keep: Set<string>;
  resting: ReadonlySet<string>;
  /** Slots that rested on the previous step. */
  rested: ReadonlySet<string>;
  phase: 'playing' | 'final' | 'ended';
  /** Step the last chord sounds on. */
  finalStep: number;
}

/** Deterministic mode's state. */
interface Seeded {
  seed: number;
  origin: number;
  delay: number;
  loopBars: number;
  model: InputModel;
  mapper: InputMapper;
  tracker: EditTracker;
  /** Musical seconds at the start of the next step. */
  clock: number;
  /** Sensor-clock time up to which inputs have been read. */
  readT: number;
  base: SongSpec;
  song: Song | undefined;
  version: string;
  edits: EditView[];
  /** Step within the loop of the latest step. */
  pos: number;
  /** The clock skipped: start the loop over at the position reached. */
  resync: boolean;
  /** Evolve on: bars per generation, and the generation reached with its song. */
  evolve: { bars: number; k: number; spec: SongSpec } | undefined;
  instruments: boolean;
  /** Pending edits, worked out once per change of the tracker. */
  pending: { version: number; atBar: number; list: PendingEdit[] };
}

/** Fingerprint distance that counts as a new scene. */
const SCENE_DISTANCE = 0.35;
/** Steps the distance must hold before the pattern is rewritten. */
const SCENE_HOLD = STEPS_PER_BEAT;
/** How a section may end, by weight. */
const SECTION_ENDINGS: readonly [FxId, number][] = [
  ['stutter', 3],
  ['brake', 1],
  ['tapeStop', 1],
];
/** Fewest bars between two scene changes. */
const SCENE_MIN_BARS = 8;
/** Per-step decay of a sensor's onset envelope. */
const ONSET_DECAY = 0.6;
/** Voices an accent prefers, in order. */
const ACCENT_VOICES = [
  'ohat',
  'clap',
  'rim',
  'snare',
  'perc',
  'hat',
  'shaker',
  'tom',
  'zap',
  'noise',
  'kick',
];

/**
 * The music brain. Call `tick` once per 16th-note step, in order; it returns
 * the notes that start on that step. Pure TypeScript with no timers or
 * audio: the caller owns the clock.
 *
 * Sensors drive four things at once:
 * - the genome (machines, patterns, lengths, routings, harmony settings),
 *   rebuilt every section and when the sensors move far ("scene change");
 * - phrase mutations, seeded by the fine fingerprint;
 * - the modulation matrix, every step;
 * - chaos maps whose growth rate sensors set.
 * With no live sensor there is no music.
 */
export class Engine {
  readonly hub: SensorHub;
  readonly router: Router;
  private style: Style;
  private pendingStyle: Style | undefined;
  /** Salt for the hash chain in the sensor-driven mode. */
  private readonly seed0: number;
  private readonly keyRoot: number | undefined;
  private readonly fingerprinter = new Fingerprinter();
  private genome: Genome | undefined;
  private matrix: ModMatrix | undefined;
  private harmony: Harmony | undefined;
  private runners: TrackRunner[] = [];
  private realizers = new Map<string, Realizer>();
  private chain = 0;
  private step = 0;
  private sectionStart = 0;
  private section = 0;
  private waiting = true;
  private anchor: Fingerprint | undefined;
  private farSteps = 0;
  private farChannel: string | undefined;
  private farChannelId: string | undefined;
  private fillUntilStep = -1;
  private pendingAccent = 0;
  private readonly onsetEnv = new Map<string, number>();
  private readonly onsetSeen = new Map<string, number>();
  private trackState = new Map<string, { params: TrackParams; fired: number }>();
  /** Channels with an onset on the latest step. */
  private readonly freshOnsets = new Set<string>();
  /** Effects waiting to fire, in priority order; at most one fires per step. */
  private fxQueue: { fx: FxId; depth: number; steps: number; until: number; by?: string }[] = [];
  /** Step until which an exclusive effect (stutter, tape stop, …) holds the mix. */
  private fxBusyUntil = -1;
  /** The step effects are queued at: the absolute step, or the loop position in deterministic mode. */
  private fxNow = 0;
  private readonly fxCooldown = new Map<FxId, number>();
  /** How often each effect fired lately, and when last (sensor-driven mode). */
  private readonly fxWear = new Map<FxId, { level: number; at: number }>();
  /** Step the latest effect ended on. */
  private fxEndedAt = -Infinity;
  /** Step the latest effect a sensor fired ended on. */
  private sensorFxEndedAt = -Infinity;
  /** The register each tune holds until its phrase ends. */
  private heldRegister = new Map<string, number>();
  /** The lid closing fires a tape stop once until it settles again. */
  private lidLatch = false;
  private globals: GlobalParams = { tension: 0.5, brightness: 0.5, swing: 0, space: 0.5, fx: 0.5 };
  private rebuildInfo: EngineView['rebuild'] = { reason: 'start', step: 0 };
  private keySource: EngineView['keySource'] = 'sensors';
  private mutations: string[] = [];
  /** Increments whenever tracks or machines are rebuilt. */
  genomeVersion = 0;
  /** Increments whenever any pattern changes (rebuilt, mutated, evolved). */
  private patternVersion = 0;
  private trigCopies = new Map<string, (Trig | undefined)[]>();
  private trigCopiesFor = -1;
  private readonly det: Seeded | undefined;
  /** Who controls what, for the live channels. */
  private partition: Partition | undefined;
  /** The last partition of every live channel (not a Sensor lab solo): the next one sticks to it. */
  private settled: Partition | undefined;
  private partitionKey = '';
  private partitionView: PartitionView = { level: 'all', groups: [] };
  /** Bar line at which a new scene takes over, once one is due. */
  private sceneAt: number | undefined;
  private sceneRisen = false;
  /** Where the music started: the first genome and its key, for the drift. */
  private origin: { genome: Genome; key: KeyState; bar: number } | undefined;
  private drift: DriftView = { bar: 0, total: 0, harmony: 0, tracks: [], history: [], marks: [] };
  private driftHistory: number[] = [];
  private driftMarks: { bar: number; reason: RebuildReason }[] = [];
  /** The piece's form, when it has one. */
  private form: FormState | undefined;
  private formView: FormView | undefined;
  /** The record of who did what, kept while a piece with a form plays. */
  private recorder: PieceRecorder | undefined;
  private stepSeconds = 0.125;
  /** What sensors did on the latest step. */
  private news: SensorNews[] = [];

  constructor(opts: EngineOptions) {
    this.style = opts.style;
    this.seed0 = opts.seed ?? 0;
    this.keyRoot = opts.keyRoot;
    this.hub = opts.hub ?? new SensorHub();
    this.router = new Router(this.hub, mergeRules(DEFAULT_MAPPING, opts.style.mapping));
    const d = opts.deterministic;
    if (d) {
      const seed = Math.floor(d.seed) >>> 0;
      const loopBars = Math.max(1, Math.round(d.loopBars ?? DEFAULT_LOOP_BARS));
      const origin = d.origin ?? 0;
      this.det = {
        seed,
        origin,
        delay: d.inputDelay ?? DEFAULT_INPUT_DELAY,
        loopBars,
        model: new InputModel(this.hub, { origin }),
        mapper: new InputMapper({
          ...(d.mapping ? { mapping: d.mapping } : {}),
          ...(d.instruments !== undefined ? { instruments: d.instruments } : {}),
        }),
        tracker: new EditTracker({ repeat: d.repeat ?? 'toggle', sensors: d.sensors ?? 'zones' }),
        clock: 0,
        readT: -Infinity,
        base: baseSong(opts.style, seed, loopBars),
        song: undefined,
        version: '',
        edits: [],
        pos: 0,
        resync: false,
        evolve: undefined,
        instruments: d.instruments ?? true,
        pending: { version: -1, atBar: -1, list: [] },
      };
      if (d.evolve) {
        const det = this.det as Seeded;
        det.evolve = { bars: generationBars(loopBars), k: 0, spec: det.base };
      }
      this.keySource = 'seed';
    } else if (opts.form) {
      const f = opts.form;
      this.form = {
        minSeconds: f.minSeconds ?? DEFAULT_MIN_SECONDS,
        maxSeconds: f.maxSeconds ?? DEFAULT_MAX_SECONDS,
        piece: f.piece ?? 0,
        totalBars: 0,
        bar: 0,
        barSeconds: 2,
        sections: [],
        kinds: [],
        arrangement: undefined,
        themes: {},
        chords: {},
        soloists: [],
        keep: new Set(),
        resting: new Set(),
        rested: new Set(),
        phase: 'playing',
        finalStep: -1,
      };
      this.recorder = new PieceRecorder(this.form.piece, opts.style);
    }
  }

  /** True once a piece with a form has played its last chord and the bar of silence after it. */
  get ended(): boolean {
    return this.form?.phase === 'ended';
  }

  /**
   * The link of the hash chain reached: a seed for the next piece, so each
   * piece follows from every sensor reading that shaped the ones before.
   */
  get chainSeed(): number {
    return this.chain;
  }

  /** The record of the piece so far: its form and how each sensor contributed. */
  pieceLog(): PieceLog | undefined {
    const log = this.recorder?.snapshot();
    if (log && this.form) log.sections = this.form.sections.map((s) => ({ ...s }));
    return log;
  }

  /** Which source and channel controls which areas, for the channels live now. */
  get partitionInfo(): PartitionView {
    return this.partitionView;
  }

  /** The seed in deterministic mode, else undefined. */
  get seed(): number | undefined {
    return this.det?.seed;
  }

  /** Stops listening to the hub (deterministic mode keeps a log of it). */
  dispose(): void {
    this.det?.model.dispose();
  }

  get currentStyle(): Style {
    return this.style;
  }

  /** Scale in effect for the most recent step. */
  get scale(): Scale | undefined {
    return this.det ? this.songChord()?.scale : this.harmony?.scale;
  }

  /** Chord in effect for the most recent step. */
  get chord(): Chord | undefined {
    return this.det ? this.songChord()?.chord : this.harmony?.chord;
  }

  /** The key's root pitch class, once the music has started. */
  get key(): number | undefined {
    return this.det ? this.det.song?.root : this.harmony?.root;
  }

  /** True while no sensor is live, so nothing plays. */
  get isWaiting(): boolean {
    return this.waiting;
  }

  /** Switches style at the next bar line. */
  setStyle(style: Style): void {
    this.pendingStyle = style;
  }

  /** Effects in effect: the genome's choice (Free mode) or the style's. */
  get fx(): FxConfig {
    if (this.det) return this.det.song?.fx ?? this.style.fx;
    return this.genome?.fx ?? this.style.fx;
  }

  /** Every track's slot and machine, for the renderer. */
  trackMachines(): { slot: string; machineId: string; machine: Machine }[] {
    return ((this.det ? this.det.song?.tracks : this.genome?.tracks) ?? [])
      .filter((t) => t.role !== 'fx')
      .map((t) => ({
        slot: t.slot,
        machineId: t.machine,
        machine: this.style.palette.machines[t.machine] as Machine,
      }));
  }

  /** Generates the notes for the next step. `stepSeconds` drives macro smoothing. */
  tick(stepSeconds: number): NoteEvent[] {
    if (this.det) return this.tickSong(this.det, stepSeconds);
    const step = this.step++;
    this.stepSeconds = stepSeconds;
    if (this.news.length > 0) this.news = [];
    const form = this.form;
    // A piece that has ended stays silent: the caller starts the next one.
    if (form?.phase === 'ended') {
      this.router.update(stepSeconds);
      this.trackState.clear();
      return [];
    }
    const live = this.liveChannels();
    this.updatePartition(live);
    const { macros, triggers } = this.router.update(stepSeconds);
    const stepInBar = step % STEPS_PER_BAR;
    this.trackOnsets(live);

    if (live.length === 0) {
      this.waiting = true;
      this.trackState.clear();
      this.pendingAccent = 0;
      return [];
    }
    if (this.waiting) {
      // Start (or resume) on the next bar line.
      if (stepInBar !== 0) return [];
      this.waiting = false;
      this.pendingAccent = 0;
      const resume = this.genome !== undefined;
      if (this.applyPendingStyle()) {
        this.rebuild(step, this.fingerprinter.take(live), live, macros, resume ? 'style' : 'start');
      } else {
        this.rebuild(
          step,
          this.fingerprinter.take(live),
          live,
          macros,
          resume ? 'resume' : 'start',
        );
      }
    } else if (stepInBar === 0 && this.applyPendingStyle()) {
      this.rebuild(step, this.fingerprinter.take(live), live, macros, 'style');
    } else {
      if (form && stepInBar === 0) {
        this.recorder?.endBar(stepSeconds * STEPS_PER_BAR);
        form.bar++;
        form.barSeconds = stepSeconds * STEPS_PER_BAR;
      }
      this.boundaries(step, live, macros);
    }
    if (stepInBar === 0) this.measureDrift(step);
    // The bar line may have turned the piece to its last chord.
    const events =
      form && (form.phase as FormState['phase']) !== 'playing'
        ? this.playFinal(form, step)
        : this.play(step, live, macros, triggers);
    if (form) this.refreshForm(form);
    return events;
  }

  /**
   * While stopped: keeps the dials following the sensors, shared out as the
   * music would share them.
   */
  idle(dt: number): void {
    this.updatePartition(this.det ? sharing(this.det, this.det.readT) : this.liveChannels());
    this.router.update(dt);
  }

  /**
   * The clock skipped `steps` steps (the page stalled): deterministic mode
   * moves its own clock and position on with it, reading the inputs each
   * skipped step would have read and turning the song at each skipped bar
   * line, so it carries on as if it never stalled. The sensor-driven mode
   * just carries on.
   */
  skip(steps: number, stepSeconds: number): void {
    const det = this.det;
    if (!det || steps <= 0) return;
    for (let i = 0; i < steps; i++) {
      const step = this.step++;
      const t = det.origin + det.clock - det.delay;
      det.clock += stepSeconds;
      this.updatePartition(sharing(det, t));
      this.readInputs(det, t);
      if (step % STEPS_PER_BAR === 0) this.songBarLine(det, step, false);
    }
    det.resync = true;
  }

  private applyPendingStyle(): boolean {
    const style = this.pendingStyle;
    if (!style) return false;
    this.style = style;
    this.pendingStyle = undefined;
    this.router.setRules(mergeRules(DEFAULT_MAPPING, style.mapping));
    this.partitionKey = '';
    return true;
  }

  /** Shares the areas out again when the set of live channels changes. */
  private updatePartition(live: readonly { desc: SensorDescriptor; timescale: Timescale }[]): void {
    const key = live
      .map((c) => `${groupOf(c.desc)}/${c.desc.id}`)
      .sort()
      .join('|');
    if (key === this.partitionKey && this.partition) return;
    this.partitionKey = key;
    const rules = mergeRules(DEFAULT_MAPPING, this.style.mapping);
    const channels = live.map((c) => ({
      id: c.desc.id,
      kind: c.desc.kind,
      group: groupOf(c.desc),
      timescale: c.timescale,
    }));
    const p = partitionAreas(channels, rules, this.settled);
    this.partition = p;
    if (this.det || this.router.solo === undefined) this.settled = p;
    this.router.setPartition(p);
    const labels = new Map(live.map((c) => [c.desc.id, c.desc.label]));
    const groupOfId = new Map(channels.map((c) => [c.id, c.group]));
    this.partitionView = {
      level: p.level,
      groups: p.groups.map((g) => ({
        group: g.group,
        areas: [...g.areas],
        channels: Object.keys(p.channels)
          .filter((id) => groupOfId.get(id) === g.group)
          .sort()
          .map((id) => ({ id, label: labels.get(id) ?? id, areas: [...(p.channels[id] ?? [])] })),
      })),
    };
    // Sensor events follow the new owners of the effects at once.
    const genome = this.genome;
    if (genome && !this.det) {
      genome.fxTriggers = fxTriggers(
        channels,
        genome.chain,
        this.style.palette.effects ?? FX_IDS,
        p,
      );
    }
  }

  snapshot(): EngineSnapshot {
    const step = Math.max(0, this.step - 1);
    if (this.det) return this.songSnapshot(this.det, step);
    const h = this.harmony;
    const chord = h?.chord ?? { degree: 0, size: 3 };
    const sym = h ? h.chordLabel : { roman: '–', name: '–' };
    const rel = Math.max(0, step - this.sectionStart);
    const phraseBars = Math.max(1, this.style.palette.phraseBars);
    return {
      step,
      bar: Math.floor(step / STEPS_PER_BAR),
      beat: Math.floor((step % STEPS_PER_BAR) / STEPS_PER_BEAT),
      styleId: this.style.id,
      keyName: h?.keyName ?? '–',
      mode: h?.mode ?? 'ionian',
      chord,
      chordRoman: sym.roman,
      chordName: sym.name,
      macros: { ...this.router.macros },
      waiting: this.waiting,
      section: this.form ? Math.max(0, this.form.sections.length - 1) : this.section,
      phrase: Math.floor(rel / STEPS_PER_BAR / phraseBars),
      genome: (this.genome?.chain ?? 0).toString(16).padStart(8, '0').slice(0, 6),
    };
  }

  /** Tracks, routes and decisions on the latest step, for display. Nothing in it changes later. */
  view(): EngineView {
    if (this.trigCopiesFor !== this.patternVersion) {
      this.trigCopiesFor = this.patternVersion;
      this.trigCopies = new Map(
        this.runners.map((r) => [
          r.spec.slot,
          r.spec.trigs.slice(0, r.spec.length).map((t) => (t ? cloneTrig(t) : undefined)),
        ]),
      );
    }
    const tracks: TrackView[] = this.runners.map((r) => {
      const t = r.spec;
      const state = this.trackState.get(t.slot);
      const machine = this.style.palette.machines[t.machine];
      return {
        slot: t.slot,
        role: t.role,
        machine: t.machine,
        label: machine?.label ?? (t.role === 'fx' ? 'FX lane' : t.machine),
        ...(t.voice ? { voice: t.voice } : {}),
        ...(t.option !== undefined ? { option: t.option } : {}),
        length: t.length,
        scale: t.scale,
        trigs: this.trigCopies.get(t.slot) ?? [],
        version: this.patternVersion,
        position: r.position,
        loop: r.loop,
        params: { ...(state?.params ?? t.base) },
        base: { ...t.base },
        fired: state?.fired ?? 0,
        ...(this.form?.resting.has(t.slot) ? { resting: true } : {}),
        ...(this.form?.arrangement?.featured === t.slot ? { featured: true } : {}),
      };
    });
    const [lo, hi] = this.style.palette.swing;
    return {
      snapshot: this.snapshot(),
      tracks,
      routes: this.matrix?.view() ?? [],
      globals: { ...this.globals },
      swing: lerp(lo, hi, this.globals.swing),
      rebuild: { ...this.rebuildInfo },
      keySource: this.keySource,
      mutations: [...this.mutations],
      fxTriggers: (this.genome?.fxTriggers ?? []).map((t) => ({ ...t })),
      ...(this.det ? { song: this.songView(this.det) } : {}),
      partition: this.partitionView,
      drift: this.drift,
      ...(this.formView ? { form: this.formView } : {}),
      news: this.news,
    };
  }

  // Deterministic mode ------------------------------------------------------

  /**
   * One step of deterministic mode: read the inputs up to this moment, and
   * on a bar line turn the song into the version their edits call for. The
   * loop starts over every `loopBars` bars, playing exactly the same notes.
   */
  private tickSong(det: Seeded, stepSeconds: number): NoteEvent[] {
    const step = this.step++;
    const start = det.clock;
    det.clock += stepSeconds;
    // Sensors share out their effects among the channels in the log: the same log, the same share.
    const t = det.origin + start - det.delay;
    this.updatePartition(sharing(det, t));
    this.readInputs(det, t);
    this.waiting = false;
    const pos = step % (det.loopBars * STEPS_PER_BAR);
    det.pos = pos;
    const restarted = step % STEPS_PER_BAR === 0 && this.songBarLine(det, step, true);
    // After a stall the loop starts over where the clock now is.
    if (det.resync) {
      det.resync = false;
      if (!restarted) this.startLoop(det, pos);
    }
    return this.playSong(det, pos, step);
  }

  /**
   * A bar line in deterministic mode: a style picked meanwhile, a new
   * generation, or edits that changed turn the song into its new version.
   * With `play`, the loop restarts at once (true when it did); a stall's
   * skipped bar lines only turn the song, and the loop restarts after.
   */
  private songBarLine(det: Seeded, step: number, play: boolean): boolean {
    const pos = step % (det.loopBars * STEPS_PER_BAR);
    let restarted = false;
    let reason: RebuildReason | undefined = step === 0 ? 'start' : undefined;
    if (this.pendingStyle) {
      this.style = this.pendingStyle;
      this.pendingStyle = undefined;
      this.router.setRules(mergeRules(DEFAULT_MAPPING, this.style.mapping));
      det.base = baseSong(this.style, det.seed, det.loopBars);
      if (det.evolve) det.evolve = { ...det.evolve, k: 0, spec: det.base };
      reason ??= 'style';
    }
    // Evolve: a new generation starts on a loop start.
    const ev = det.evolve;
    let evolved = false;
    if (ev) {
      const k = Math.floor(Math.floor(step / STEPS_PER_BAR) / ev.bars);
      evolved = k !== ev.k;
      while (ev.k < k) {
        ev.k++;
        ev.spec = evolveBase(ev.spec, ev.k, det.instruments);
      }
    }
    const edits = det.tracker.edits();
    const editsId = editsVersion(edits);
    const version = editsId + (ev && ev.k > 0 ? `.g${ev.k}` : '');
    // An edit that lands as a generation starts is an edit first (the generation shows in the version).
    if (editsId !== det.version.replace(/\.g\d+$/, '')) reason ??= 'edit';
    if (evolved) reason ??= 'evolve';
    if (version !== det.version) reason ??= 'edit';
    if (reason) {
      const song = buildSong(ev?.spec ?? det.base, edits);
      det.edits = edits.map((e) => ({ ...e, ...describeEdit(song, e) }));
      det.version = version;
      det.song = song;
      this.genomeVersion++;
      this.patternVersion++;
      this.rebuildInfo = { reason, step };
      this.markDrift(step, reason);
      if (play) this.startLoop(det, pos);
      restarted = play;
    } else if (pos === 0 && play) {
      this.startLoop(det, 0);
      restarted = true;
    }
    this.measureSongDrift(det, step);
    return restarted;
  }

  /** How far the song playing is from the seed's own. */
  private measureSongDrift(det: Seeded, step: number): void {
    const song = det.song;
    if (!song) return;
    const shape = (x: SongSpec) => ({ tracks: x.tracks, harmony: x.genes });
    const key = (x: SongSpec) => ({ root: x.root, mode: String(x.modeIndex) });
    const d = genomeDistance(shape(det.base), shape(song), { a: key(det.base), b: key(song) });
    this.pushDrift(Math.floor(step / STEPS_PER_BAR), d);
  }

  /** Edits registered since the last bar line, waiting for the next. */
  private pendingEdits(det: Seeded): PendingEdit[] {
    const atBar = Math.floor(Math.max(0, this.step - 1) / STEPS_PER_BAR) + 1;
    const cache = det.pending;
    if (cache.version === det.tracker.version && cache.atBar === atBar) return cache.list;
    const song = det.song;
    const now = new Map(det.tracker.edits().map((e) => [e.input, e]));
    const applied = new Map(det.edits.map((e) => [e.input, e]));
    const list: PendingEdit[] = [];
    for (const input of new Set([...now.keys(), ...applied.keys()])) {
      const next = now.get(input);
      const was = applied.get(input);
      if (next && was && next.count === was.count) continue;
      const e = (next ?? was) as EditView;
      list.push({
        ...e,
        count: next?.count ?? 0,
        was: was?.count ?? 0,
        atBar,
        ...(song ? describeEdit(song, e) : {}),
      });
    }
    list.sort((a, b) => (a.input < b.input ? -1 : a.input > b.input ? 1 : 0));
    det.pending = { version: det.tracker.version, atBar, list };
    return list;
  }

  /** Hands every press and reading up to time `t` to the edit tracker. */
  private readInputs(det: Seeded, t: number): void {
    for (const e of det.model.presses(det.readT, t)) {
      const desc = det.model.describe(e.id);
      const mapped = desc && det.mapper.press(e, desc.kind);
      if (!desc || !mapped) continue;
      det.tracker.press(pressInput(e), pressSource(e, desc.label), mapped.effect, mapped.repeat);
    }
    for (const id of det.model.takeRemoved()) det.tracker.forget(id);
    for (const r of det.model.readings(t)) {
      const desc = det.model.describe(r.id);
      const mapped = desc && det.mapper.sensor(desc, r.timescale, domainsOf(this.partition, r.id));
      if (mapped) {
        det.tracker.reading(r.id, r.label, r.x, mapped.map, {
          ...mapped,
          ...(desc.circular ? { circular: true } : {}),
        });
      }
    }
    det.readT = t;
  }

  /**
   * Starts the loop over with fresh runners, LFOs, chaos maps and effects,
   * then plays it silently up to `pos`, so the song sounds at `pos` exactly
   * as if it had been playing from the start of the loop.
   */
  private startLoop(det: Seeded, pos: number): void {
    const song = det.song;
    if (!song) return;
    this.runners = song.tracks.map(
      (t) => new TrackRunner(t, new Rng(hashInts(det.seed, slotSeed(t.slot), 0x5eed))),
    );
    this.realizers = new Map(song.tracks.map((t) => [t.slot, new Realizer()]));
    this.matrix = new ModMatrix(song.matrix);
    this.fxQueue = [];
    this.fxCooldown.clear();
    this.fxBusyUntil = -1;
    this.trackState.clear();
    for (let p = 0; p < pos; p++) this.playSong(det, p, -1);
  }

  /** The notes of step `pos` of the loop, stamped with the absolute `step`. */
  private playSong(det: Seeded, pos: number, step: number): NoteEvent[] {
    const song = det.song;
    const matrix = this.matrix;
    if (!song || !matrix) return [];
    const { palette } = song.style;
    const stepInBar = pos % STEPS_PER_BAR;
    const loopSteps = det.loopBars * STEPS_PER_BAR;
    this.fxNow = pos;
    const macros = songMacros(song);

    matrix.clearExternal();
    for (const m of MACROS) matrix.setSource(macroSource(m), 2 * macros[m] - 1);
    const offsets = matrix.evaluate();
    const off = (id: string) => offsets.get(id) ?? 0;
    this.globals = {
      tension: clamp(macros.tension + off(globalDest('tension'))),
      brightness: clamp(macros.brightness + off(globalDest('brightness'))),
      space: clamp(macros.space + off(globalDest('space'))),
      swing: clamp(song.swingLevel / (LEVELS - 1) + off(globalDest('swing'))),
      fx: clamp(0.5 + off(globalDest('fx'))),
    };

    const slot = song.chords[Math.floor(pos / song.chordSteps) % song.chords.length];
    if (!slot) return [];
    const h: HarmonyContext = {
      scale: slot.scale,
      chord: slot.chord,
      nextRoot: slot.nextRoot,
      chordMoves: slot.chordMoves,
      key: song.root,
      stepsUntilChordChange: song.chordSteps - (pos % song.chordSteps),
      stepInBar,
    };
    // The last bar of a loop of four bars or more plays its fills: a turnaround.
    const fill = det.loopBars >= 4 && pos >= loopSteps - STEPS_PER_BAR;

    const events: NoteEvent[] = [];
    const fired = new Map<string, number>();
    let nei = false;
    for (const runner of this.runners) {
      const spec = runner.spec;
      const params = {} as TrackParams;
      for (const p of TRACK_PARAMS) params[p] = clamp(spec.base[p] + off(trackDest(spec.slot, p)));
      let trigs = runner.step(pos, params, { fill, nei });
      if (spec.role === 'fx') {
        for (const f of trigs) if (f.trig.fx) this.queueFx(f.trig.fx, f.trig.vel, f.len);
        this.trackState.set(spec.slot, { params, fired: 0 });
        continue;
      }
      nei = runner.lastCond;
      const realizer = this.realizers.get(spec.slot) as Realizer;
      if (
        spec.role === 'drone' &&
        stepInBar === 0 &&
        trigs.length === 0 &&
        realizer.droneStale(h.scale)
      ) {
        const first = spec.trigs.find((t) => t);
        if (first) trigs = [{ trig: first, index: 0, micro: 0, len: spec.length / spec.scale }];
      }
      let firedVel = 0;
      if (!song.muted.has(spec.slot)) {
        for (const f of trigs) {
          const evs = this.realize(spec, f, params, h, macros, step, loopSteps - pos, realizer);
          for (const e of evs) e.loopStep = pos;
          events.push(...evs);
          for (const e of evs) firedVel = Math.max(firedVel, e.vel);
        }
      }
      if (firedVel > 0) fired.set(spec.slot, firedVel);
      this.trackState.set(spec.slot, { params, fired: firedVel });
    }

    const fx = this.emitFx(pos);
    if (fx) {
      fx.step = step;
      fx.loopStep = pos;
      const lane = this.trackState.get('fx');
      if (lane) lane.fired = fx.vel;
    }
    matrix.advance(offsets, fired);
    const out = capEvents(events, palette.maxEventsPerStep);
    if (fx) out.push(fx);
    return out;
  }

  private songChord() {
    const det = this.det;
    const song = det?.song;
    if (!det || !song) return undefined;
    return song.chords[Math.floor(det.pos / song.chordSteps) % song.chords.length];
  }

  private songSnapshot(det: Seeded, step: number): EngineSnapshot {
    const slot = this.songChord();
    return {
      step,
      bar: Math.floor(step / STEPS_PER_BAR),
      beat: Math.floor((step % STEPS_PER_BAR) / STEPS_PER_BEAT),
      styleId: this.style.id,
      keyName: slot?.keyName ?? '–',
      mode: slot?.mode ?? 'ionian',
      chord: slot?.chord ?? { degree: 0, size: 3 },
      chordRoman: slot?.roman ?? '–',
      chordName: slot?.name ?? '–',
      macros: { ...this.router.macros },
      waiting: this.waiting,
      section: 0,
      phrase: Math.floor(det.pos / STEPS_PER_BAR),
      genome: det.version,
      seed: det.seed,
    };
  }

  private songView(det: Seeded): SongView {
    return {
      version: det.version,
      loopBar: Math.floor(det.pos / STEPS_PER_BAR),
      loopBars: det.loopBars,
      edits: det.edits,
      pending: this.pendingEdits(det),
      sensors: det.tracker.sensors(),
      muted: [...(det.song?.muted ?? [])],
      ...(det.evolve ? { evolve: { generation: det.evolve.k, bars: det.evolve.bars } } : {}),
    };
  }

  /** Live channels, or only the soloed one while the Sensor lab solos a channel. */
  private liveChannels(): ChannelState[] {
    const solo = this.router.solo;
    return this.hub.list().filter((c) => !c.stale && (solo === undefined || c.desc.id === solo));
  }

  private trackOnsets(live: readonly ChannelState[]): void {
    this.freshOnsets.clear();
    for (const [id, e] of this.onsetEnv) this.onsetEnv.set(id, e * ONSET_DECAY);
    for (const ch of live) {
      const id = ch.desc.id;
      const seen = this.onsetSeen.get(id);
      // Onsets from before the channel was first seen do not count.
      if (seen === undefined) this.onsetEnv.set(id, 0);
      else if (ch.lastOnsetT > seen) {
        this.onsetEnv.set(id, 1);
        this.freshOnsets.add(id);
      }
      this.onsetSeen.set(id, ch.lastOnsetT);
    }
  }

  /** Section ends, scene changes and phrase mutations, all on bar lines. */
  private boundaries(step: number, live: readonly ChannelState[], macros: Readonly<Macros>): void {
    const fp = this.fingerprinter.take(live);
    const form = this.form;
    if (form && form.phase !== 'playing') {
      // The last chord rings, then a bar of silence, then the piece is over.
      if (step >= form.finalStep + FINAL_BARS * STEPS_PER_BAR) form.phase = 'ended';
      return;
    }
    const kind = form?.kinds[form.kinds.length - 1];
    // A piece's intro and outro play out whatever the sensors do.
    const steady = kind === 'intro' || kind === 'outro';
    const change =
      this.anchor && !steady
        ? fingerprintChange(this.anchor, fp)
        : { distance: 0, channel: undefined };
    if (change.distance > SCENE_DISTANCE) {
      this.farSteps++;
      this.farChannel = change.channel?.label;
      this.farChannelId = change.channel?.id;
      if (this.farSteps >= SCENE_HOLD && this.sceneAt === undefined) {
        // The next bar line with time to rise into it, once the scene has had its bars,
        // and never past the section's end, where it would be lost in the section's rebuild.
        let at = (Math.floor(step / STEPS_PER_BAR) + 1) * STEPS_PER_BAR;
        if (at - step < 4) at += STEPS_PER_BAR;
        const end = this.sectionEnd(step);
        // In a piece, a new scene waits for the phrase to end.
        if (form) {
          const phrase = Math.max(1, this.style.palette.phraseBars);
          const bars = this.barsIn(step) + (at - (step - (step % STEPS_PER_BAR))) / STEPS_PER_BAR;
          at += ((phrase - (bars % phrase)) % phrase) * STEPS_PER_BAR;
        }
        this.sceneAt = Math.min(
          Math.max(at, this.sectionStart + SCENE_MIN_BARS * STEPS_PER_BAR),
          end,
        );
        this.sceneRisen = false;
      }
    } else {
      this.farSteps = 0;
      this.sceneAt = undefined;
    }
    // A new scene is coming: rise into it during the bar before.
    const left = this.sceneAt !== undefined ? this.sceneAt - step : 0;
    if (this.sceneAt !== undefined && !this.sceneRisen && left <= STEPS_PER_BAR && left >= 2) {
      this.sceneRisen = true;
      this.queueFx('sweep', 0.8, left);
    }
    if (step % STEPS_PER_BAR !== 0) return;
    const { palette } = this.style;
    const barsIn = this.barsIn(step);
    const sectionBars = this.sectionLength();
    // A section that ends while the sensors are far from where it started ends in a new
    // scene, even if they have not held there long enough to call one yet.
    const scene =
      (this.sceneAt !== undefined && step >= this.sceneAt) ||
      (barsIn >= sectionBars && this.farSteps > 0);
    if (form) {
      if (barsIn >= sectionBars && kind === 'outro') this.startFinal(form, step, macros);
      else if (scene || barsIn >= sectionBars) {
        this.section++;
        this.nextSection(form, step, fp, live, macros, scene);
      } else if (barsIn > 0 && barsIn % Math.max(1, palette.phraseBars) === 0 && this.genome) {
        const amount = clamp(0.25 + 0.75 * macros.variation);
        const rng = new Rng(hashInts(this.chain, form.bar, fp.fineHash));
        this.mutations = mutatePhrase(this.genome, rng, amount, palette, form.keep);
        this.patternVersion++;
        this.harmony?.onPhraseStart(this.harmonyInputs(macros));
      }
      return;
    }
    if (scene) {
      this.section++;
      this.rebuild(step, fp, live, macros, 'scene');
    } else if (barsIn >= palette.sectionBars) {
      this.section++;
      this.rebuild(step, fp, live, macros, 'section');
    } else if (barsIn > 0 && barsIn % Math.max(1, palette.phraseBars) === 0 && this.genome) {
      const amount = clamp(0.25 + 0.75 * macros.variation);
      const rng = new Rng(hashInts(this.chain, barsIn, fp.fineHash));
      this.mutations = mutatePhrase(this.genome, rng, amount, palette);
      this.patternVersion++;
      this.harmony?.onPhraseStart(this.harmonyInputs(macros));
    }
  }

  /**
   * Writes the next genome. A section going by, a new scene or a resume
   * evolve the one playing (a little, more, quite a lot), so the music keeps
   * its identity and drifts; the start and a new style write a fresh one.
   */
  private rebuild(
    step: number,
    fp: Fingerprint,
    live: readonly ChannelState[],
    macros: Readonly<Macros>,
    reason: RebuildReason,
    /** A piece's section: the theme it goes back to, and how far it moves from it. */
    from?: { base: Genome; rate: number; chords?: readonly number[] },
  ): void {
    const prev = this.genome;
    this.chain = prev ? nextChain(this.chain, fp, this.section) : firstChain(this.seed0, fp);
    const fresh = buildGenome(this.style, fp, this.chain, this.section, macros, this.partition);
    let genome = fresh;
    if (from) {
      const evolved = evolveGenome(from.base, fresh, new Rng(hashInts(this.chain, 0xe701)), {
        rate: from.rate,
        drift: driftOf(this.style),
        palette: this.style.palette,
      });
      genome = evolved.genome;
      delete genome.harmony.progression;
      if (from.chords) genome.harmony.progression = [...from.chords];
      this.mutations = evolved.changes;
    } else if (prev && (reason === 'section' || reason === 'scene' || reason === 'resume')) {
      const rate =
        reason === 'scene'
          ? EVOLVE_SCENE
          : reason === 'resume'
            ? EVOLVE_RESUME
            : EVOLVE_SECTION * (0.5 + macros.variation);
      const evolved = evolveGenome(prev, fresh, new Rng(hashInts(this.chain, 0xe701)), {
        rate,
        drift: driftOf(this.style),
        palette: this.style.palette,
      });
      genome = evolved.genome;
      this.mutations = evolved.changes;
    } else {
      this.mutations = [];
    }
    this.genome = genome;
    this.matrix = new ModMatrix(genome.matrix);
    this.runners = genome.tracks.map(
      (t) => new TrackRunner(t, new Rng(hashInts(this.chain, slotSeed(t.slot), 0x5eed))),
    );
    // A track keeps its voicing only while it is the same instrument in the same slot.
    const before = new Map((prev?.tracks ?? []).map((t) => [t.slot, t]));
    this.realizers = new Map(
      genome.tracks.map((t) => {
        const old = before.get(t.slot);
        const same = old && old.role === t.role && old.machine === t.machine;
        return [t.slot, (same && this.realizers.get(t.slot)) || new Realizer()];
      }),
    );
    this.sectionStart = step;
    this.anchor = fp;
    this.farSteps = 0;
    this.sceneAt = undefined;
    this.genomeVersion++;
    this.patternVersion++;
    const channel = reason === 'scene' ? this.farChannel : undefined;
    if (reason === 'scene' && this.farChannelId) this.tell(this.farChannelId, 'scene', 'New scene');
    this.rebuildInfo = { reason, step, ...(channel ? { channel } : {}) };
    this.markDrift(step, reason);

    // The harmony reads this step's modulated tension and brightness.
    this.evaluateGlobals(live, macros);
    const inputs = this.harmonyInputs(macros);
    if (!this.harmony) {
      const root = this.keyRoot ?? hashInts(fp.coarseHash, 12) % 12;
      this.keySource = this.keyRoot !== undefined ? 'place' : 'sensors';
      this.harmony = new Harmony(
        this.style.palette,
        new Rng(hashInts(this.chain, 0x4a11)),
        genome.harmony,
        inputs,
        root,
      );
    } else {
      const harmony = this.harmony;
      harmony.setGenes(this.style.palette, genome.harmony, inputs);
      if (reason === 'scene' || reason === 'resume') {
        // A new scene starts in a new key: next to the place's key, or one the sensors pick.
        // Inside a piece it stays a fifth away, so the theme comes back as itself.
        const root =
          this.keyRoot !== undefined || from
            ? mod(harmony.root + (hashInts(this.chain) % 2 === 0 ? 7 : 5), 12)
            : hashInts(fp.coarseHash, this.chain) % 12;
        harmony.setRoot(root, inputs);
        this.keySource = this.keyRoot !== undefined ? 'place' : 'sensors';
      } else {
        const before = harmony.root;
        harmony.onSectionStart(inputs);
        if (harmony.root !== before) this.keySource = 'colour';
        const chordSteps = Math.max(1, Math.round(genome.harmony.chordRateBars * STEPS_PER_BAR));
        harmony.advance(inputs, this.chordStartsPhrase(0, chordSteps));
      }
    }
    // The theme's own chords, or new ones, going round for the whole section.
    this.harmony.startProgression(genome.harmony.progression, inputs, !prev);
    if (this.harmony.progression.length > 0) {
      genome.harmony.progression = [...this.harmony.progression];
    }
    this.heldRegister.clear();
    if (!prev || reason === 'start' || reason === 'style') {
      const h = this.harmony as Harmony;
      this.origin = {
        genome: cloneGenome(genome),
        key: { root: h.root, mode: h.mode },
        bar: Math.floor(step / STEPS_PER_BAR),
      };
      this.driftHistory = [];
      this.driftMarks = [{ bar: 0, reason }];
      if (this.form) this.startPiece(this.form, fp, macros);
    }
    this.recorder?.setStyle(this.style);
    this.recorder?.setKey((this.harmony as Harmony).keyName);
  }

  // A piece's form ----------------------------------------------------------

  /** Bars into the section playing, at a bar line. */
  private barsIn(step: number): number {
    const form = this.form;
    if (form) return form.bar - (form.sections[form.sections.length - 1]?.startBar ?? 0);
    return Math.floor((step - this.sectionStart) / STEPS_PER_BAR);
  }

  /** Bars the section playing lasts. */
  private sectionLength(): number {
    const section = this.form?.sections[this.form.sections.length - 1];
    return section ? section.bars : this.style.palette.sectionBars;
  }

  /** The step the section playing ends on. */
  private sectionEnd(step: number): number {
    const bar = step - (step % STEPS_PER_BAR);
    return bar + Math.max(0, this.sectionLength() - this.barsIn(bar)) * STEPS_PER_BAR;
  }

  /** Sections count in phrases; in whole choruses where the style's own sections do. */
  private formUnit(): number {
    const { palette } = this.style;
    return palette.chordScales && palette.sectionBars % CHORUS_BARS === 0
      ? CHORUS_BARS
      : Math.max(1, palette.phraseBars);
  }

  /** The first bar of a piece: how long it will last, and its intro. */
  private startPiece(form: FormState, fp: Fingerprint, macros: Readonly<Macros>): void {
    const genome = this.genome as Genome;
    form.bar = 0;
    form.barSeconds = this.stepSeconds * STEPS_PER_BAR;
    form.phase = 'playing';
    form.sections = [];
    form.kinds = [];
    form.soloists = [];
    form.themes = { riff: cloneGenome(genome) };
    form.chords = {};
    if (genome.harmony.progression) form.chords.band = [...genome.harmony.progression];
    // The fine detail of the readings picks the length inside the range.
    const pick = hashInts(this.chain, fp.fineHash, 0x1e9) / 2 ** 32;
    form.totalBars = planBars(form.barSeconds, pick, form.minSeconds, form.maxSeconds);
    this.openSection(form, 'intro', fp, macros, undefined);
  }

  /**
   * Opens a section on the genome just written: who is put forward, the
   * melody a voice or a solo asks for, and who rests on which bar.
   */
  private openSection(
    form: FormState,
    kind: SectionKind,
    fp: Fingerprint,
    macros: Readonly<Macros>,
    chosenBy: ChosenBy | undefined,
    barsCap = Infinity,
  ): void {
    const genome = this.genome as Genome;
    const { palette } = this.style;
    const tracks = genome.tracks.filter((t) => t.role !== 'fx');
    const nth = form.kinds.filter((k) => k === kind).length;
    const rng = new Rng(hashInts(this.chain, fp.fineHash, form.kinds.length, 0xf0f1));
    const unit = this.formUnit();
    const step =
      kind === 'intro' || kind === 'outro' || kind === 'break' ? Math.min(unit, 4) : unit;
    // Calm sensors take their time; busy ones move on.
    const wanted = sectionBars(
      kind,
      form.barSeconds,
      unit,
      kind === 'break' ? 0.5 : 1 - macros.energy,
    );
    const bars = Math.max(step, Math.min(wanted, Math.floor(barsCap / step) * step));

    form.keep = new Set();
    let soloist: TrackSpec | undefined;
    if (kind === 'voice') {
      const voice = pickFeatured(tracks, ['lead', 'arp', 'chords', 'pad']);
      const theme = form.themes.voice?.tracks.find(
        (t) => t.slot === voice?.slot && t.machine === voice.machine,
      );
      if (voice && voice.role !== 'pad') {
        if (theme) {
          // The voice sings its line again.
          voice.trigs = theme.trigs.map((t) => (t ? cloneTrig(t) : undefined));
          voice.length = theme.length;
          voice.scale = theme.scale;
        } else {
          voice.trigs = writeMelody(
            rng,
            voice,
            palette.machines[voice.machine],
            'voice',
            genome.density,
          );
          voice.length = MAX_TRACK_LENGTH;
          voice.scale = 1;
        }
        form.keep.add(voice.slot);
      }
      form.themes.voice = cloneGenome(genome);
    } else if (kind === 'riff') {
      form.themes.riff = cloneGenome(genome);
    } else if (kind === 'solo') {
      soloist = pickSoloist(tracks, rng, form.soloists);
      if (soloist) {
        form.soloists.push(soloist.slot);
        soloist.trigs = writeMelody(
          rng,
          soloist,
          palette.machines[soloist.machine],
          'solo',
          clamp(0.3 + 0.7 * macros.energy),
        );
        soloist.length = MAX_TRACK_LENGTH;
        soloist.scale = 1;
        form.keep.add(soloist.slot);
      }
    }
    const arrangement = arrange({
      kind,
      bars,
      tracks,
      nth,
      rng,
      energy: macros.energy,
      ...(soloist ? { soloist: soloist.slot } : {}),
    });
    form.arrangement = arrangement;
    const featured = tracks.find((t) => t.slot === arrangement.featured);
    const label = featured ? (palette.machines[featured.machine]?.label ?? featured.machine) : '';
    // A section a new scene cut short lasted as long as it played.
    const before = form.sections[form.sections.length - 1];
    if (before && before.startBar + before.bars !== form.bar) {
      form.sections = [
        ...form.sections.slice(0, -1),
        { ...before, bars: Math.max(1, form.bar - before.startBar) },
      ];
    }
    const section: SectionView = {
      kind,
      label: sectionLabel(kind, nth, label),
      startBar: form.bar,
      bars,
      ...(featured ? { featured: { slot: featured.slot, label } } : {}),
      ...(chosenBy ? { chosenBy } : {}),
    };
    form.kinds = [...form.kinds, kind];
    form.sections = [...form.sections, section];
    form.resting = arrangement.resting(0);
    this.patternVersion++;
    if (chosenBy) this.tell(chosenBy.channelId, 'section', section.label);
  }

  /** The sensor that drives a dial most, with the word for what it did. */
  private dialOwner(macro: MacroId, why: string): ChosenBy | undefined {
    let best: { id: string; weight: number } | undefined;
    for (const r of this.router.getRoutes().macros) {
      if (r.macro !== macro) continue;
      const ch = this.hub.get(r.channelId);
      if (!ch || ch.stale) continue;
      if (!best || r.weight > best.weight) best = { id: r.channelId, weight: r.weight };
    }
    const ch = best && this.hub.get(best.id);
    return ch ? { channelId: ch.desc.id, label: ch.desc.label, why } : undefined;
  }

  /**
   * The next section of a piece. The sensors' dials choose its kind (or a
   * scene change cuts to it); a riff or a voice goes back to its theme and
   * moves on a little from it, a solo and the outro play over the riff.
   */
  private nextSection(
    form: FormState,
    step: number,
    fp: Fingerprint,
    live: readonly ChannelState[],
    macros: Readonly<Macros>,
    scene: boolean,
  ): void {
    const unit = this.formUnit();
    const outroBars = sectionBars('outro', form.barSeconds, unit, 1 - macros.energy);
    const left = form.totalBars - FINAL_BARS - form.bar - outroBars;
    const rng = new Rng(hashInts(this.chain, fp.fineHash, form.kinds.length, 0xf0f0));
    const kind = chooseSection({
      history: form.kinds,
      barsLeft: left - (unit - 1),
      macros,
      rng,
      contrast: scene,
    });
    const riff = form.themes.riff ?? (this.genome as Genome);
    const base =
      kind === 'voice'
        ? (form.themes.voice ?? riff)
        : kind === 'break'
          ? (this.genome ?? riff)
          : riff;
    const rate = scene
      ? FORM_SCENE
      : kind === 'voice' && !form.themes.voice
        ? FORM_NEW_VOICE
        : kind === 'riff' || kind === 'voice'
          ? FORM_RETURN * (0.5 + macros.variation)
          : FORM_BACKING;
    // The band keeps its chords for the whole piece, and the voice has its own.
    const chords = kind === 'voice' ? form.chords.voice : form.chords.band;
    // A new scene moves the piece on: the voice it comes back to will be a new one.
    if (scene) form.themes = { riff };
    let chosenBy: ChosenBy | undefined;
    if (scene && this.farChannelId) {
      chosenBy = { channelId: this.farChannelId, label: this.farChannel ?? '', why: 'moved' };
    } else if (kind !== 'outro') {
      const dial = SECTION_DIAL[kind];
      chosenBy = this.dialOwner(dial.macro, dial.why);
    }
    this.rebuild(step, fp, live, macros, scene ? 'scene' : 'section', {
      base,
      rate,
      ...(chords ? { chords } : {}),
    });
    if (kind === 'voice') form.chords.voice ??= this.harmony?.progression;
    this.openSection(form, kind, fp, macros, chosenBy, kind === 'outro' ? Infinity : left);
  }

  /** The outro is over: the band comes home on one last chord. */
  private startFinal(form: FormState, step: number, macros: Readonly<Macros>): void {
    form.phase = 'final';
    form.finalStep = step;
    form.resting = new Set();
    form.arrangement = undefined;
    this.harmony?.home(this.harmonyInputs(macros));
    if (this.recorder) this.recorder.complete = true;
  }

  /** The last chord on its first step, then silence. */
  private playFinal(form: FormState, step: number): NoteEvent[] {
    const harmony = this.harmony;
    const events: NoteEvent[] = [];
    this.fxQueue = [];
    if (step === form.finalStep && harmony) {
      const h: HarmonyContext = {
        scale: harmony.scale,
        chord: harmony.chord,
        nextRoot: harmony.nextRoot,
        chordMoves: false,
        key: harmony.root,
        stepsUntilChordChange: FINAL_BARS * STEPS_PER_BAR,
        stepInBar: 0,
      };
      const hold: Partial<Record<TrackRole, number>> = {
        bass: 12,
        chords: 14,
        pad: 16,
        drone: 16,
        lead: 10,
        arp: 8,
      };
      let cymbal = false;
      for (const runner of this.runners) {
        const spec = runner.spec;
        const part = partOf(spec);
        if (!part) continue;
        const params = { ...spec.base };
        let vel = 0;
        if (spec.role === 'drum') {
          // One hit to land on: the kick, and one cymbal or the snare over it.
          if (part === 'kick') vel = 0.85;
          else if ((part === 'hats' || part === 'snare') && !cymbal) {
            cymbal = true;
            vel = 0.6;
          }
          if (vel > 0) {
            events.push({
              part: spec.slot,
              role: 'drum',
              step,
              durSteps: 2,
              vel,
              voice: spec.voice ?? 'perc',
              params,
            });
          }
        } else {
          vel = 0.78;
          const len = hold[spec.role] ?? 8;
          const realizer = this.realizers.get(spec.slot) ?? new Realizer();
          const note = { tone: 0, chord: true, oct: 0 };
          for (const midi of realizer.notes(spec, note, h, params.tune, len)) {
            events.push({
              part: spec.slot,
              role: spec.role,
              step,
              durSteps: len,
              vel,
              midi,
              params,
            });
          }
        }
        this.trackState.set(spec.slot, { params, fired: vel });
      }
    } else {
      for (const state of this.trackState.values()) state.fired = 0;
    }
    return capEvents(events, Math.max(8, this.style.palette.maxEventsPerStep));
  }

  /** The form as the app sees it, refreshed every step. */
  private refreshForm(form: FormState): void {
    const section = form.sections[form.sections.length - 1];
    const prev = this.formView;
    const resting = prev && sameSet(prev.resting, form.resting) ? prev.resting : [...form.resting];
    this.formView = {
      piece: form.piece,
      sections: form.sections,
      barInSection: form.bar - (section?.startBar ?? 0),
      bar: form.bar,
      totalBars: form.totalBars,
      resting,
      ending: form.phase !== 'playing',
      ended: form.phase === 'ended',
    };
  }

  /** Every live sensor's reading, and what its routes and dials moved on this step. */
  private credit(live: readonly ChannelState[], matrix: ModMatrix, macros: Readonly<Macros>): void {
    const rec = this.recorder;
    if (!rec) return;
    const partition = this.partition;
    for (const ch of live) {
      rec.reading({
        id: ch.desc.id,
        label: ch.desc.label,
        group: groupOf(ch.desc),
        kind: ch.desc.kind,
        ...(ch.desc.unit ? { unit: ch.desc.unit } : {}),
        areas: partition?.channels[ch.desc.id] ?? [],
        level: ch.features.level,
        activity: ch.features.activity,
      });
    }
    const roles = new Map(this.runners.map((r) => [r.spec.slot, r.spec.role as string]));
    const roleOf = (slot: string) => roles.get(slot);
    const drivers = this.dialDrivers();
    const viaDial = (macro: MacroId, amount: number, domain: Domain) => {
      for (const d of drivers.get(macro) ?? []) rec.credit(d.id, domain, amount * d.share);
    };
    const before = this.creditBefore.matrix === matrix ? this.creditBefore : undefined;
    const now: number[] = [];
    let i = 0;
    matrix.eachContribution((r, value) => {
      const was = before?.values[i];
      now[i++] = value;
      const amount =
        CREDIT_HELD * Math.abs(value) +
        (was === undefined ? 0 : CREDIT_MOVED * Math.abs(value - was));
      if (amount < 1e-4) return;
      const area = destArea(r.dest, roleOf);
      if (r.source.startsWith('s:')) {
        if (area) rec.credit(parseSensorSource(r.source).channelId, domainOf(area), amount);
      } else if (r.source.startsWith('m:')) {
        const macro = r.source.slice(2) as MacroId;
        viaDial(macro, amount, domainOf(area ?? MACRO_AREA[macro]));
      }
    });
    // What the dials do on their own: note density, chords, the mode, the room.
    for (const m of MACROS) {
      const far = Math.abs(macros[m] - MACRO_INFO[m].fallback) * 2;
      const was = before?.macros[m];
      const moved = was === undefined ? 0 : Math.abs(macros[m] - was);
      viaDial(m, CREDIT_DIAL * (CREDIT_HELD * far + CREDIT_MOVED * moved), domainOf(MACRO_AREA[m]));
    }
    this.creditBefore = { matrix, values: now, macros: { ...macros } };
    rec.step();
  }

  /** Who drives each dial, with their shares of it. */
  private dialDrivers(): Map<MacroId, { id: string; share: number }[]> {
    const routes = this.router.getRoutes().macros;
    if (routes === this.driversFor) return this.drivers;
    this.driversFor = routes;
    const out = new Map<MacroId, { id: string; share: number }[]>();
    for (const m of MACROS) {
      const mine = routes.filter((r) => r.macro === m);
      const total = mine.reduce((a, r) => a + r.weight, 0);
      if (total > 0)
        out.set(
          m,
          mine.map((r) => ({ id: r.channelId, share: r.weight / total })),
        );
    }
    this.drivers = out;
    return out;
  }

  /** Every link's value on the step before, to tell what moved from what was held. */
  private creditBefore: {
    matrix: ModMatrix | undefined;
    values: number[];
    macros: Partial<Macros>;
  } = { matrix: undefined, values: [], macros: {} };
  private drivers = new Map<MacroId, { id: string; share: number }[]>();
  private driversFor: unknown;

  /** True when the chord after the one starting at `rel` starts a phrase. */
  private chordStartsPhrase(rel: number, chordSteps: number): boolean {
    const phraseSteps = Math.max(1, this.style.palette.phraseBars) * STEPS_PER_BAR;
    return (rel + chordSteps) % phraseSteps === 0;
  }

  /** Sets this step's sources and works out the globals, without moving the matrix on. */
  private evaluateGlobals(live: readonly ChannelState[], macros: Readonly<Macros>): void {
    const matrix = this.matrix;
    const genome = this.genome;
    if (!matrix || !genome) return;
    this.setSources(matrix, live, macros);
    const offsets = matrix.evaluate();
    this.globals = globalsFrom(macros, genome.swing, offsets);
  }

  private setSources(matrix: ModMatrix, live: readonly ChannelState[], macros: Readonly<Macros>) {
    matrix.clearExternal();
    for (const ch of live) {
      const id = ch.desc.id;
      const f = ch.features;
      matrix.setSource(sensorSource(id, 'level'), 2 * f.level - 1);
      matrix.setSource(sensorSource(id, 'activity'), f.activity);
      matrix.setSource(sensorSource(id, 'trend'), f.trend);
      matrix.setSource(sensorSource(id, 'onset'), this.onsetEnv.get(id) ?? 0);
      matrix.setSource(sensorSource(id, 'jitter'), 2 * jitterOf(ch.raw) - 1);
    }
    for (const m of MACROS) matrix.setSource(macroSource(m), 2 * macros[m] - 1);
  }

  private markDrift(step: number, reason: RebuildReason): void {
    const bar = Math.floor(step / STEPS_PER_BAR) - (this.origin?.bar ?? 0);
    this.driftMarks = [...this.driftMarks, { bar, reason }].slice(-64);
  }

  /** At every bar line: how far the genome playing is from the first one. */
  private measureDrift(step: number): void {
    const origin = this.origin;
    const genome = this.genome;
    const harmony = this.harmony;
    if (!origin || !genome || !harmony) return;
    const d = genomeDistance(origin.genome, genome, {
      a: origin.key,
      b: { root: harmony.root, mode: harmony.mode },
    });
    this.pushDrift(Math.floor(step / STEPS_PER_BAR) - origin.bar, d);
  }

  private pushDrift(bar: number, d: { total: number; harmony: number; tracks: TrackDistance[] }) {
    this.driftHistory = [...this.driftHistory, d.total].slice(-DRIFT_HISTORY);
    this.drift = {
      bar,
      total: d.total,
      harmony: d.harmony,
      tracks: d.tracks,
      history: this.driftHistory,
      marks: this.driftMarks,
    };
  }

  private harmonyInputs(macros: Readonly<Macros>): HarmonyInputs {
    return {
      tension: this.globals.tension,
      brightness: this.globals.brightness,
      texture: macros.texture,
      color: macros.color,
    };
  }

  private play(
    step: number,
    live: readonly ChannelState[],
    macros: Readonly<Macros>,
    triggers: Readonly<Triggers>,
  ): NoteEvent[] {
    const genome = this.genome;
    const matrix = this.matrix;
    const harmony = this.harmony;
    if (!genome || !matrix || !harmony) return [];
    const { palette } = this.style;
    const stepInBar = step % STEPS_PER_BAR;
    const rel = step - this.sectionStart;
    this.fxNow = step;

    // External sources for the matrix.
    this.setSources(matrix, live, macros);
    const offsets = matrix.evaluate();
    const off = (id: string) => offsets.get(id) ?? 0;
    this.globals = globalsFrom(macros, genome.swing, offsets);
    this.credit(live, matrix, macros);
    const form = this.form;
    const sectionBars = this.sectionLength();
    const barsInSection = form ? this.barsIn(step) : Math.floor(rel / STEPS_PER_BAR);
    const kind = form?.kinds[form.kinds.length - 1];
    if (form && stepInBar === 0 && form.arrangement) {
      form.resting = form.arrangement.resting(barsInSection);
    }

    // Harmony: chords change on the genome's chord rate, counted from the section start.
    const chordSteps = Math.max(1, Math.round(genome.harmony.chordRateBars * STEPS_PER_BAR));
    if (rel > 0 && rel % chordSteps === 0) {
      harmony.advance(this.harmonyInputs(macros), this.chordStartsPhrase(rel, chordSteps));
    }
    const h: HarmonyContext = {
      scale: harmony.scale,
      chord: harmony.chord,
      nextRoot: harmony.nextRoot,
      chordMoves: harmony.chordMoves,
      key: harmony.root,
      stepsUntilChordChange: chordSteps - (rel % chordSteps),
      stepInBar,
    };

    // Fills: the last bar of a phrase sometimes, the end of a section always, or on request.
    if (stepInBar === 0) {
      const barsIn = barsInSection;
      const phraseBars = Math.max(1, palette.phraseBars);
      const lastOfPhrase = barsIn % phraseBars === phraseBars - 1;
      const lastOfSection = barsIn === sectionBars - 1;
      const auto = new Rng(hashInts(this.chain, barsIn, 0xf111)).chance(macros.variation * 0.6);
      // An intro and an outro stay plain: the band is coming in, or leaving.
      const plain = kind === 'intro' || kind === 'outro';
      if ((lastOfSection && kind !== 'outro') || (lastOfPhrase && auto && !plain)) {
        this.fillUntilStep = step + STEPS_PER_BAR;
      }
    }
    if (triggers.fill > 0) {
      this.fillUntilStep = Math.max(this.fillUntilStep, step + STEPS_PER_BAR - stepInBar);
      this.creditTrigger('fill', stepInBar);
    }
    const fill = step < this.fillUntilStep;
    if (triggers.accent > 0) {
      this.pendingAccent = Math.max(this.pendingAccent, triggers.accent);
      this.creditTrigger('accent', stepInBar);
    }

    const phraseSteps = Math.max(1, palette.phraseBars) * STEPS_PER_BAR;
    const inPhrase = rel % phraseSteps;
    const lineUp = driftOf(this.style).phase < PHASE_DRIFT;
    // Rolls close a phrase; all through it they only chatter.
    const rolls = fill || inPhrase % (2 * STEPS_PER_BAR) >= 2 * STEPS_PER_BAR - STEPS_PER_BEAT;
    const events: NoteEvent[] = [];
    const fired = new Map<string, number>();
    const sectionLeft = Math.max(1, this.sectionEnd(step) - step);
    let nei = false;
    // Sensor events fire effects first, so a shake or a clap answers at once.
    this.sensorFx(live);
    const lastBar = barsInSection === sectionBars - 1;
    // A break and a long intro rise into what follows.
    if (
      lastBar &&
      stepInBar === 8 &&
      (kind === 'break' || (kind === 'intro' && sectionBars >= 8))
    ) {
      this.queueFx('sweep', 0.7, 8);
    }
    // The end of a section sometimes stutters, brakes or stops into the next one.
    if (stepInBar === 12 && lastBar && kind !== 'intro' && kind !== 'outro' && kind !== 'break') {
      const rng = new Rng(hashInts(this.chain, 0x57a7));
      const allowed = palette.effects ?? FX_IDS;
      const endings = SECTION_ENDINGS.filter(([fx]) => allowed.includes(fx));
      if (endings.length > 0 && rng.chance(0.1 + 0.2 * macros.variation)) {
        const [ending] = endings[rng.weightedIndex(endings.map(([, w]) => w))] as [FxId, number];
        this.queueFx(ending, 0.8, Math.min(4, FX_INFO[ending].steps));
      }
    }
    for (const runner of this.runners) {
      const spec = runner.spec;
      const params = {} as TrackParams;
      for (const p of TRACK_PARAMS) params[p] = clamp(spec.base[p] + off(trackDest(spec.slot, p)));
      const melodic = spec.role === 'lead' || spec.role === 'arp';
      const tonal = melodic || spec.role === 'bass' || spec.role === 'chords';
      // Sensors may fill a tune in or thin its uncertain notes, never pull its sure ones out.
      if (tonal && spec.role !== 'bass') params.prob = Math.max(params.prob, TUNE_PROB_FLOOR);
      if (tonal) params.tune = this.holdRegister(spec.slot, params.tune, inPhrase, stepInBar);
      // Whatever its length, a pattern starts again with the phrase (a long one every other phrase).
      const cycle = Math.ceil(spec.length / (spec.scale || 1) / phraseSteps - 1e-9) * phraseSteps;
      if (lineUp && spec.role !== 'drone' && rel > 0 && rel % cycle === 0) runner.realign();
      let trigs = runner.step(rel, params, {
        fill,
        nei,
        ...(tonal ? { steady: hashInts(this.seed0, slotSeed(spec.slot), 0x57ea) } : {}),
      });
      if (spec.role === 'fx') {
        // The effects lane waits while the band comes in and while it leaves.
        if (kind !== 'intro' && kind !== 'outro') {
          const rested = (step - this.fxEndedAt) * this.stepSeconds >= FX_LANE_GAP;
          for (const f of trigs) {
            if (f.trig.fx && rested) this.queueFx(f.trig.fx, 0.8 * f.trig.vel, f.len);
          }
        }
        this.trackState.set(spec.slot, { params, fired: 0 });
        continue;
      }
      nei = runner.lastCond;
      const realizer = this.realizers.get(spec.slot) as Realizer;
      if (inPhrase === 0) realizer.breathe();
      if (melodic && !this.breathes(spec, barsInSection, kind)) {
        this.trackState.set(spec.slot, { params, fired: 0 });
        continue;
      }
      if (!rolls && !form?.keep.has(spec.slot)) for (const f of trigs) delete f.retrig;
      // The arrangement rests this track: it keeps counting, and plays nothing.
      if (form?.resting.has(spec.slot)) {
        this.trackState.set(spec.slot, { params, fired: 0 });
        continue;
      }
      if (form?.arrangement) params.level = clamp(params.level + form.arrangement.trim(spec.slot));
      // A held part that comes back from a rest starts its note on the bar line.
      const back = !!form?.rested.has(spec.slot) && (spec.role === 'drone' || spec.role === 'pad');
      // A drone whose note left the key restarts on the bar line.
      if (
        (spec.role === 'drone' || back) &&
        stepInBar === 0 &&
        trigs.length === 0 &&
        (back || realizer.droneStale(h.scale))
      ) {
        const fallback: Trig = {
          vel: 0.7,
          len: spec.length,
          prob: 1,
          cond: { kind: 'always' },
          micro: 0,
        };
        trigs = [
          {
            trig: spec.trigs.find((t) => t) ?? fallback,
            index: 0,
            micro: 0,
            len: spec.role === 'drone' ? spec.length / spec.scale : STEPS_PER_BAR,
          },
        ];
      }
      let firedVel = 0;
      for (const f of trigs) {
        const evs = this.realize(spec, f, params, h, macros, step, sectionLeft, realizer);
        events.push(...evs);
        for (const e of evs) firedVel = Math.max(firedVel, e.vel);
      }
      if (firedVel > 0) fired.set(spec.slot, firedVel);
      this.trackState.set(spec.slot, { params, fired: firedVel });
    }

    // A sensor onset asked for an accent: play it on the next eighth-note slot.
    if (this.pendingAccent > 0 && stepInBar % 2 === 0) {
      this.accent(events, step, fired);
      this.pendingAccent = 0;
    }

    const fx = this.emitFx(step);
    if (fx) {
      const lane = this.trackState.get('fx');
      if (lane) lane.fired = fx.vel;
    }
    if (form) form.rested = form.resting;

    matrix.advance(offsets, fired);
    const out = capEvents(events, palette.maxEventsPerStep);
    if (fx) out.push(fx);
    return out;
  }

  /**
   * The register a tune plays in: it follows the sensors from one phrase to
   * the next, or at a bar line when they move far, so a phrase keeps its
   * shape instead of sliding about under it.
   */
  private holdRegister(slot: string, now: number, inPhrase: number, stepInBar: number): number {
    const held = this.heldRegister.get(slot);
    if (held !== undefined) {
      const far = Math.abs(now - held);
      const move = inPhrase === 0 ? far > REGISTER_MOVE : stepInBar === 0 && far > REGISTER_JUMP;
      if (!move) return held;
    }
    this.heldRegister.set(slot, now);
    return now;
  }

  /**
   * True when a melodic track plays in this bar of its section. Tunes take a
   * breath: the one in front a bar in every eight or four, the ones behind
   * about half the time. A sung line or a solo has rests of its own, and an
   * intro or an outro its own entries.
   */
  private breathes(spec: TrackSpec, bar: number, kind: SectionKind | undefined): boolean {
    const form = this.form;
    if (kind === 'intro' || kind === 'outro' || form?.keep.has(spec.slot)) return true;
    const front =
      form?.arrangement?.featured === spec.slot ||
      this.runners.filter((r) => r.spec.role === 'lead' || r.spec.role === 'arp').length < 2;
    const masks = front ? BREATHS_FRONT : BREATHS_BACK;
    const mask = masks[hashInts(this.seed0, slotSeed(spec.slot), this.section) % masks.length];
    return mask?.[bar % BREATH_BARS] !== '0';
  }

  private queueFx(fx: FxId, depth: number, steps: number, by?: string): void {
    const allowed = this.style.palette.effects ?? FX_IDS;
    if (!allowed.includes(fx)) return;
    this.fxQueue.push({
      fx,
      depth,
      steps: Math.max(1, steps),
      until: this.fxNow + FX_WAIT,
      ...(by ? { by } : {}),
    });
  }

  /** An accent or a fill goes to the sensors whose events asked for it. */
  private creditTrigger(trigger: 'accent' | 'fill', stepInBar: number): void {
    for (const r of this.router.getRoutes().triggers) {
      if (r.trigger !== trigger || !this.freshOnsets.has(r.channelId)) continue;
      this.tell(r.channelId, trigger, trigger === 'fill' ? 'Fill' : 'Accent', stepInBar / 4);
      this.recorder?.credit(
        r.channelId,
        'rhythm',
        trigger === 'fill' ? CREDIT_FILL : CREDIT_ACCENT,
      );
    }
  }

  /** A sensor did something: the screen says so now, and the piece's record keeps it. */
  private tell(channelId: string, what: SensorMark['what'], text: string, beat = 0): void {
    const sensor = this.hub.get(channelId)?.desc.label ?? channelId;
    this.news.push({ channelId, sensor, what, text });
    this.recorder?.mark(channelId, what, text, beat);
  }

  /** Effects fired by sensor events: onsets, or the lid closing fast. */
  private sensorFx(live: readonly ChannelState[]): void {
    const triggers = this.genome?.fxTriggers ?? [];
    for (const t of triggers) {
      if (this.freshOnsets.has(t.channelId)) {
        this.queueFx(t.fx, 0.9, FX_INFO[t.fx].steps, t.channelId);
      }
    }
    for (const ch of live) {
      if (ch.desc.kind !== 'lid.angle' || !owns(this.partition, ch.desc.id, 'space.fx')) continue;
      if (!this.lidLatch && ch.features.trend < -0.6) {
        this.lidLatch = true;
        this.queueFx('tapeStop', 1, FX_INFO.tapeStop.steps, ch.desc.id);
      } else if (ch.features.trend > -0.2) {
        this.lidLatch = false;
      }
    }
  }

  /**
   * Fires at most one queued effect: the first that is not cooling down and,
   * if it takes over the mix, does not clash with one already playing.
   */
  private emitFx(step: number): NoteEvent | undefined {
    // Effects that could not fire wait a beat for their turn, then drop.
    this.fxQueue = this.fxQueue.filter((c) => c.until >= step);
    const i = this.fxQueue.findIndex((c) => {
      const info = FX_INFO[c.fx];
      // The mix rests between the effects that sensors fire.
      if (c.by && (step - this.sensorFxEndedAt) * this.stepSeconds < FX_GAP) return false;
      if ((this.fxCooldown.get(c.fx) ?? -1) > step) return false;
      return !(info.exclusive && step < this.fxBusyUntil);
    });
    if (i >= 0) {
      const c = this.fxQueue.splice(i, 1)[0] as (typeof this.fxQueue)[number];
      const info = FX_INFO[c.fx];
      // The same effect queued twice fires once.
      this.fxQueue = this.fxQueue.filter((q) => q.fx !== c.fx);
      this.fxCooldown.set(c.fx, step + c.steps + Math.max(info.rest, this.wearOut(c.fx, step)));
      this.fxEndedAt = step + c.steps;
      if (c.by) this.sensorFxEndedAt = this.fxEndedAt;
      if (info.exclusive) this.fxBusyUntil = step + c.steps;
      if (c.by) {
        this.tell(c.by, 'fx', info.label, (step % STEPS_PER_BAR) / 4);
        this.recorder?.credit(c.by, 'space', CREDIT_FX_STEP * c.steps);
      }
      return {
        part: 'fx',
        role: 'fx',
        step,
        durSteps: c.steps,
        vel: clamp(c.depth * (0.5 + this.globals.fx), 0.1, 1),
        fx: c.fx,
      };
    }
    return undefined;
  }

  /** Notes that an effect fired and returns how long it now rests, in steps. */
  private wearOut(fx: FxId, step: number): number {
    if (this.det) return 0;
    const was = this.fxWear.get(fx);
    const faded = was ? Math.floor(((step - was.at) * this.stepSeconds) / FX_WEAR_FADE) : 0;
    const level = was ? Math.min(FX_WEAR_MAX, Math.max(0, was.level + 1 - faded)) : 0;
    this.fxWear.set(fx, { level, at: step });
    return Math.ceil((FX_WEAR_REST * 2 ** level) / this.stepSeconds);
  }

  private realize(
    spec: TrackSpec,
    f: FiredTrig,
    params: Readonly<TrackParams>,
    h: HarmonyContext,
    macros: Readonly<Macros>,
    step: number,
    sectionLeft: number,
    realizer: Realizer,
  ): NoteEvent[] {
    const { trig } = f;
    const locked = { ...params };
    if (trig.locks) {
      for (const [p, v] of Object.entries(trig.locks) as [keyof TrackParams, number][]) {
        // A lock colours its step; it never throws a tune into another register.
        const depth = p === 'tune' && spec.role !== 'drum' ? 0 : (LOCK_DEPTH[p] ?? 1);
        locked[p] = clamp(params[p] + depth * (v - spec.base[p]));
      }
    }
    const vel = clamp(trig.vel * (0.75 + 0.5 * macros.energy), 0.05, 1);
    let len = f.len;
    if (
      spec.role === 'bass' ||
      spec.role === 'chords' ||
      spec.role === 'pad' ||
      spec.role === 'lead'
    ) {
      len = Math.min(len, h.stepsUntilChordChange);
    } else if (spec.role === 'drone') {
      len = Math.min(len, sectionLeft);
    }
    const base: Omit<NoteEvent, 'midi'> = {
      part: spec.slot,
      role: spec.role,
      step,
      durSteps: Math.max(0.25, len),
      vel,
      params: locked,
      ...(Math.abs(f.micro) > 1e-6 ? { micro: f.micro } : {}),
      ...(f.retrig ? { retrig: f.retrig } : {}),
      ...(trig.slide ? { slide: true } : {}),
    };
    if (spec.role === 'drum') return [{ ...base, voice: spec.voice ?? 'perc' }];
    return realizer.notes(spec, trig.note, h, locked.tune, len).map((midi) => ({ ...base, midi }));
  }

  private accent(events: NoteEvent[], step: number, fired: Map<string, number>): void {
    const drums = this.runners
      .map((r) => r.spec)
      .filter((t) => t.role === 'drum' && !this.form?.resting.has(t.slot));
    if (drums.length === 0) return;
    const rank = (t: TrackSpec) => {
      const i = ACCENT_VOICES.indexOf(t.voice ?? '');
      return i < 0 ? ACCENT_VOICES.length : i;
    };
    const track = [...drums].sort((a, b) => rank(a) - rank(b))[0] as TrackSpec;
    const vel = Math.min(1, 0.6 + 0.4 * this.pendingAccent);
    const existing = events.find((e) => e.part === track.slot);
    if (existing) {
      existing.vel = Math.max(existing.vel, vel);
    } else {
      const params = this.trackState.get(track.slot)?.params ?? track.base;
      events.push({
        part: track.slot,
        role: 'drum',
        step,
        durSteps: 1,
        vel,
        voice: track.voice ?? 'perc',
        params: { ...params },
      });
    }
    fired.set(track.slot, Math.max(fired.get(track.slot) ?? 0, vel));
    const state = this.trackState.get(track.slot);
    if (state) state.fired = Math.max(state.fired, vel);
  }
}

function sameSet(a: readonly string[], b: ReadonlySet<string>): boolean {
  return a.length === b.size && a.every((x) => b.has(x));
}

/** The globals of a step: the dials plus what the matrix routes into them. */
function globalsFrom(
  macros: Readonly<Macros>,
  swing: number,
  offsets: ReadonlyMap<string, number>,
): GlobalParams {
  const off = (id: string) => offsets.get(id) ?? 0;
  return {
    tension: clamp(macros.tension + off(globalDest('tension'))),
    brightness: clamp(macros.brightness + off(globalDest('brightness'))),
    space: clamp(macros.space + off(globalDest('space'))),
    swing: clamp(swing + off(globalDest('swing'))),
    fx: clamp(0.5 + off(globalDest('fx'))),
  };
}

/** Macros of a song: the defaults, with its space and brightness levels. */
function songMacros(song: SongSpec): Macros {
  return {
    ...defaultMacros(),
    space: (song.spaceLevel + 0.5) / LEVELS,
    brightness: (song.brightnessLevel + 0.5) / LEVELS,
  };
}

/** What an edit does to a song, and the tracks it lands on. */
function describeEdit(song: SongSpec, e: EditView): { description: string; slots: string[] } {
  return {
    description: describeEffect(song, e.effect),
    slots: e.effect.target === undefined ? [] : effectTargets(song, e.effect).map((t) => t.slot),
  };
}

/** A number per track slot, for seeding its rolls. */
/**
 * The channels deterministic mode shares the areas among: the continuous
 * sensors heard by `t`. Keys, buttons and shakes act through their presses
 * wherever they are, and a sensor that has not read yet can do nothing with
 * an area, so neither takes one from a sensor that can.
 */
function sharing(det: Seeded, t: number): { desc: SensorDescriptor; timescale: Timescale }[] {
  const heard = new Set(det.model.readings(t).map((r) => r.id));
  return det.model
    .channels()
    .filter((c) => heard.has(c.desc.id) && sensorEffect(c.desc, c.timescale) !== undefined);
}

function slotSeed(slot: string): number {
  return Number(slot.slice(1)) || slot.length;
}

/** Which input a press belongs to: a key, a MIDI key or button of a channel, or a channel's onsets. */
function pressInput(e: SensorEvent): string {
  const v = Math.round(e.value);
  switch (e.kind) {
    case 'key':
      return `key:${KEY_CODES[v] ?? v}`;
    case 'onset':
      return `onset:${e.id}`;
    default:
      return `${e.kind}:${e.id}:${v}`;
  }
}

/** A press as the user would name it: "Key A", "Shake", "Keys C4", "Buttons 3". */
function pressSource(e: SensorEvent, label: string): string {
  const v = Math.round(e.value);
  switch (e.kind) {
    case 'key': {
      const code = KEY_CODES[v];
      return code ? `Key ${keyName(code)}` : 'Another key';
    }
    case 'note':
      return `${label} ${noteName(v)}`;
    case 'button':
      return `${label} ${v + 1}`;
    case 'onset':
      return label;
  }
}

/**
 * Keeps at most `max` notes on one step. When there are too many, chord
 * notes go first, highest first, so the texture thins without losing a line.
 */
export function capEvents(events: NoteEvent[], max: number): NoteEvent[] {
  if (events.length <= max) return events;
  const out = [...events];
  while (out.length > max) {
    const counts = new Map<string, number>();
    for (const e of out) counts.set(e.part, (counts.get(e.part) ?? 0) + 1);
    let part = '';
    let most = 1;
    for (const [p, c] of counts) if (c > most) [part, most] = [p, c];
    if (!part) {
      out.sort((a, b) => b.vel - a.vel);
      out.length = max;
      break;
    }
    let drop = -1;
    out.forEach((e, i) => {
      if (e.part === part && (drop < 0 || (e.midi ?? 0) > ((out[drop] as NoteEvent).midi ?? 0)))
        drop = i;
    });
    out.splice(drop, 1);
  }
  return out;
}
