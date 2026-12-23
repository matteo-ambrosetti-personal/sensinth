import {
  clamp,
  hashInts,
  hashString,
  expLerp,
  lerp,
  neutralParams,
  stepDuration,
  swingOffset,
  type FxConfig,
  type GlobalParams,
  type Machine,
  type Macros,
  type NoteEvent,
  type Style,
  type TrackParams,
  type TrackRole,
} from '@sensinth/core';
import { PerformanceFx, type FxPlaying } from './fx/performance';
import { createImpulse, createSoftClipCurve } from './fx/reverb';
import { DrumMachine } from './instruments/drums';
import { FmInstrument } from './instruments/fm';
import { OrganInstrument } from './instruments/organ';
import { PadInstrument } from './instruments/pad';
import { TonalInstrument } from './instruments/tonal';
import type { Instrument } from './instruments/types';
import { createCrackleBuffer, createNoiseBuffer } from './noise';
import { cutoffHz, levelGain, panValue, resonanceQ, sendGain } from './params';
import { WaveTable } from './waves';

/**
 * A note's timing offset for humanizing, 0..1, from what the note is rather
 * than from a running generator: the same note on the same step of a loop
 * always lands the same way.
 */
function humanizeOf(ev: NoteEvent): number {
  return hashInts(hashString(ev.part), ev.loopStep ?? ev.step, ev.midi ?? 0, 0x4a) / 2 ** 32;
}

/** What the renderer follows every step. */
export interface RenderState {
  macros: Readonly<Macros>;
  globals: Readonly<GlobalParams>;
  /** 0.5 straight .. 0.66 shuffled. */
  swing: number;
  tracks: readonly { slot: string; params: Readonly<TrackParams> }[];
}

/** A track's machine, as the engine reports it. */
export interface TrackMachine {
  slot: string;
  machineId: string;
  machine: Machine;
}

/**
 * One track's signal path:
 * instrument → filter → (clean + driven) → level → mute → pan → mix and sends.
 * The analyser listens after the mute, so a muted track's scope goes flat.
 */
interface TrackChain {
  machineId: string;
  instrument: Instrument;
  filter: BiquadFilterNode;
  dry: GainNode;
  wet: GainNode;
  level: GainNode;
  mute: GainNode;
  pan: StereoPannerNode;
  reverb: GainNode;
  delay: GainNode;
  analyser: AnalyserNode;
  patchGain: number;
  filterRange: [number, number] | undefined;
  params: TrackParams;
}

const MASTER_GAIN = 0.75;
const DEFAULT_REVERB_SECONDS = 2.4;
/** Seconds for param changes to glide, so modulation never clicks. */
const GLIDE = 0.025;
/** Most a track's drive pushes into the shaper. */
const MAX_DRIVE = 8;
/** Delay feedback (around both echoes of the ping-pong) when no dub throw is playing. */
const FEEDBACK = 0.3;
/** What the second echo of the ping-pong keeps of the first. */
const PONG = 0.7;
/** Below this the mix is rumble no speaker plays and every compressor hears. */
const RUMBLE_HZ = 42;
/** The returns stay out of the low end, where reverb and echoes turn to mud. */
const RETURN_HP_HZ = 220;
/**
 * Where each kind of track sits in the mix, as a gain on its patch. Measured
 * one track at a time, the basses played 8 to 10 dB over the chords and the
 * leads and 20 dB over the hats: they come down, and the parts that carry
 * the tune and the detail come up.
 */
const ROLE_MIX: Partial<Record<TrackRole, number>> = {
  bass: 0.5,
  drone: 0.7,
  lead: 1.35,
  chords: 1.25,
  arp: 1.2,
};
const KICK_MIX = 0.75;
const DRUM_MIX = 1.25;

function mixOf(machine: Machine): number {
  if (machine.patch.type === 'drum') return machine.patch.voice === 'kick' ? KICK_MIX : DRUM_MIX;
  return ROLE_MIX[machine.role] ?? 1;
}

/** The FX lane's slot; muting it silences the triggered effects. */
const FX_SLOT = 'fx';

/** Points in the mix with their own analyser: the two returns and the mix after the effects. */
export type BusId = 'reverb' | 'delay' | 'fx';

/**
 * Turns note events into sound. Each track has its own filter, drive,
 * level, pan, reverb and delay sends and analyser, all following the
 * modulation matrix every step. Triggered effects (stutter, tape stop,
 * riser, …) play on the whole mix, which then ends in a master low-pass that
 * follows `brightness`, a compressor and a soft clipper, so output never
 * clips. Uses only standard Web Audio, so it also works offline.
 */
export class Renderer {
  private tracks = new Map<string, TrackChain>();
  private readonly muted = new Set<string>();
  /** Effects in effect: the style's, or the genome's pick in Free mode. */
  private fx: FxConfig;
  private swing = 0.5;
  private stepSeconds = stepDuration(120);
  private readonly waves: WaveTable;
  private readonly noise: AudioBuffer;
  /** Every track, before the reverb and delay returns join. */
  private readonly mixBus: GainNode;
  private readonly dryBus: GainNode;
  private readonly reverbBus: GainNode;
  private readonly delayBus: GainNode;
  private readonly delay: DelayNode;
  private readonly delayPong: DelayNode;
  /** Where the delay takes its input: the sends, and what it feeds back. */
  private readonly delayIn: GainNode;
  private readonly feedback: GainNode;
  /** The style's own level, so every style plays about as loud. */
  private readonly trim: GainNode;
  /** Into the reverb at full level, for the wash. */
  private readonly washIn: GainNode;
  private readonly perf: PerformanceFx;
  private readonly reverbReturn: GainNode;
  /** A high-pass in front of the reverb. */
  private readonly reverbIn: BiquadFilterNode;
  private readonly buses: Record<BusId, AnalyserNode>;
  private readonly filter: BiquadFilterNode;
  private readonly driveCurve: Float32Array<ArrayBuffer>;
  private convolver: ConvolverNode;
  private reverbSeconds = DEFAULT_REVERB_SECONDS;
  /** Tape wobble: slow drift plus faster flutter, summed into every tonal voice's detune. */
  private readonly wobble: GainNode;
  private readonly wobbleDrift: GainNode;
  private readonly wobbleFlutter: GainNode;
  private readonly crackle: GainNode;
  readonly output: GainNode;

  constructor(
    readonly ctx: BaseAudioContext,
    style: Style,
    destination: AudioNode = ctx.destination,
  ) {
    this.fx = style.fx;
    this.waves = new WaveTable(ctx);
    this.noise = createNoiseBuffer(ctx);
    this.driveCurve = createSoftClipCurve(2);

    this.dryBus = ctx.createGain();
    this.filter = ctx.createBiquadFilter();
    this.filter.type = 'lowpass';
    this.filter.Q.value = 0.5;
    // Glue rather than squash: a slow, gentle compressor that the kick does not pump.
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -16;
    comp.knee.value = 12;
    comp.ratio.value = 2.5;
    comp.attack.value = 0.02;
    comp.release.value = 0.25;
    const rumble = ctx.createBiquadFilter();
    rumble.type = 'highpass';
    rumble.frequency.value = RUMBLE_HZ;
    rumble.Q.value = 0.54;
    // A second stage: together a fourth-order filter, steep enough to keep the kicks' tails out.
    const rumble2 = ctx.createBiquadFilter();
    rumble2.type = 'highpass';
    rumble2.frequency.value = RUMBLE_HZ;
    rumble2.Q.value = 1.31;
    // The low end a little leaner, and a dip where the ear is most sensitive and tires first.
    const low = ctx.createBiquadFilter();
    low.type = 'lowshelf';
    low.frequency.value = 110;
    low.gain.value = -3;
    const air = ctx.createBiquadFilter();
    air.type = 'highshelf';
    air.frequency.value = 5000;
    air.gain.value = 0.5;
    const presence = ctx.createBiquadFilter();
    presence.type = 'peaking';
    presence.frequency.value = 3200;
    presence.Q.value = 0.8;
    presence.gain.value = -2.5;
    this.trim = ctx.createGain();
    const clip = ctx.createWaveShaper();
    clip.curve = createSoftClipCurve();
    clip.oversample = '2x';
    this.output = ctx.createGain();
    this.output.gain.value = MASTER_GAIN;
    this.mixBus = ctx.createGain();
    this.mixBus.connect(this.dryBus);
    this.output.connect(destination);

    // Reverb bus: tracks send into it, `space` sets its return.
    this.reverbBus = ctx.createGain();
    this.washIn = ctx.createGain();
    this.convolver = ctx.createConvolver();
    this.convolver.buffer = createImpulse(ctx, this.reverbSeconds);
    this.reverbReturn = ctx.createGain();
    this.reverbReturn.connect(this.dryBus);
    this.reverbIn = ctx.createBiquadFilter();
    this.reverbIn.type = 'highpass';
    this.reverbIn.frequency.value = RETURN_HP_HZ;
    this.reverbBus.connect(this.reverbIn);
    this.washIn.connect(this.reverbIn);
    this.reverbIn.connect(this.convolver).connect(this.reverbReturn);

    // Tempo-synced feedback delay, darkened on every repeat.
    this.delayBus = ctx.createGain();
    this.delay = ctx.createDelay(2);
    this.feedback = ctx.createGain();
    this.feedback.gain.value = FEEDBACK;
    // A ping-pong: the first echo to one side, the second to the other, round again.
    // The feedback loop holds one delay (twice the echo time) and has one way out, `damp`:
    // the echoes on the first side are a delay beside the loop, fed by what goes in and by
    // what comes round. A loop the rest of the graph can enter at two points is rendered
    // either of two ways by the browser, a block of samples apart, from one run to the next.
    const damp = ctx.createBiquadFilter();
    damp.type = 'lowpass';
    damp.frequency.value = 3500;
    const thin = ctx.createBiquadFilter();
    thin.type = 'highpass';
    thin.frequency.value = RETURN_HP_HZ;
    this.delayPong = ctx.createDelay(4);
    const first = ctx.createBiquadFilter();
    first.type = 'lowpass';
    first.frequency.value = 3500;
    const pong = ctx.createGain();
    pong.gain.value = PONG;
    const round = ctx.createGain();
    round.gain.value = FEEDBACK;
    const left = ctx.createStereoPanner();
    left.pan.value = -0.55;
    const right = ctx.createStereoPanner();
    right.pan.value = 0.55;
    this.delayIn = ctx.createGain();
    this.delayBus.connect(thin).connect(this.delayIn);
    // The loop: in → delay of two echoes → damp → feedback → in.
    const loop = ctx.createGain();
    this.delayIn.connect(loop).connect(this.delayPong).connect(damp);
    damp.connect(this.feedback).connect(loop);
    // Out of it: the second echo, and what comes round for the first side.
    damp.connect(pong).connect(right).connect(this.dryBus);
    this.delayIn.connect(this.delay);
    damp.connect(round).connect(this.delay);
    this.delay.connect(first).connect(left).connect(this.dryBus);

    // Triggered effects on the whole mix, before the master filter.
    this.perf = new PerformanceFx(ctx, {
      mix: this.mixBus,
      reverbIn: this.washIn,
      delayIn: this.delayIn,
      delayFeedback: this.feedback.gain,
      feedbackRest: FEEDBACK,
      noise: this.noise,
    });
    this.dryBus.connect(this.perf.input);
    this.perf.output
      .connect(this.filter)
      .connect(rumble)
      .connect(rumble2)
      .connect(low)
      .connect(presence)
      .connect(air)
      .connect(this.trim)
      .connect(comp)
      .connect(clip)
      .connect(this.output);

    const analyser = (from: AudioNode) => {
      const a = ctx.createAnalyser();
      a.fftSize = 512;
      from.connect(a);
      return a;
    };
    this.buses = {
      reverb: analyser(this.reverbReturn),
      delay: analyser(damp),
      fx: analyser(this.perf.output),
    };

    // Tape wobble LFOs (depth set per style in `update`).
    this.wobble = ctx.createGain();
    this.wobbleDrift = ctx.createGain();
    this.wobbleFlutter = ctx.createGain();
    this.wobbleDrift.gain.value = 0;
    this.wobbleFlutter.gain.value = 0;
    const drift = ctx.createOscillator();
    drift.frequency.value = 0.55;
    const flutter = ctx.createOscillator();
    flutter.frequency.value = 3.3;
    drift.connect(this.wobbleDrift).connect(this.wobble);
    flutter.connect(this.wobbleFlutter).connect(this.wobble);
    drift.start();
    flutter.start();

    // Vinyl crackle bed.
    this.crackle = ctx.createGain();
    this.crackle.gain.value = 0;
    const crackleSrc = ctx.createBufferSource();
    crackleSrc.buffer = createCrackleBuffer(ctx);
    crackleSrc.loop = true;
    const crackleHp = ctx.createBiquadFilter();
    crackleHp.type = 'highpass';
    crackleHp.frequency.value = 900;
    crackleSrc.connect(crackleHp).connect(this.crackle).connect(this.dryBus);
    crackleSrc.start();

    this.setStyle(style);
    this.setTempo(style.defaultTempo);
  }

  /** Effects for a style; its tracks arrive through `setTracks`. */
  setStyle(style: Style): void {
    this.setFx(style.fx);
  }

  /** Switches effects (reverb tail, delay time, crackle, wobble, …) without touching the tracks. */
  setFx(fx: FxConfig): void {
    this.fx = fx;
    this.trim.gain.setTargetAtTime(Math.pow(10, (fx.trimDb ?? 0) / 20), this.ctx.currentTime, 0.3);
    this.setReverbLength(fx.reverbSeconds ?? DEFAULT_REVERB_SECONDS);
    this.setTempo(60 / (this.stepSeconds * 4));
  }

  /**
   * Builds a chain per track. A track that keeps its machine keeps its chain;
   * a new machine fades the old one out.
   */
  setTracks(machines: readonly TrackMachine[]): void {
    const next = new Map<string, TrackChain>();
    for (const m of machines) {
      const old = this.tracks.get(m.slot);
      if (old && old.machineId === m.machineId) {
        next.set(m.slot, old);
        this.tracks.delete(m.slot);
      } else {
        next.set(m.slot, this.createChain(m));
      }
    }
    // Whatever is left is gone or replaced: let it ring out, then drop it.
    const t = this.ctx.currentTime;
    for (const chain of this.tracks.values()) {
      chain.level.gain.setTargetAtTime(0, t + 0.05, 0.15);
      if ('close' in this.ctx) {
        setTimeout(() => {
          chain.instrument.output.disconnect();
          chain.pan.disconnect();
        }, 2500);
      }
    }
    this.tracks = next;
  }

  /** Silences a track (or brings it back). The music keeps evolving underneath. */
  setMuted(slot: string, muted: boolean): void {
    if (muted) this.muted.add(slot);
    else this.muted.delete(slot);
    if (slot === FX_SLOT && muted) this.perf.stop();
    const chain = this.tracks.get(slot);
    chain?.mute.gain.setTargetAtTime(muted ? 0 : 1, this.ctx.currentTime, 0.02);
  }

  isMuted(slot: string): boolean {
    return this.muted.has(slot);
  }

  /** Triggered effects playing at `time` (audio clock). */
  fxAt(time: number): FxPlaying[] {
    return this.perf.activeAt(time);
  }

  /** The analyser on a return or on the mix after the effects. */
  busAnalyser(bus: BusId): AnalyserNode {
    return this.buses[bus];
  }

  /** The analyser after a track's mute and pan, for its scope. */
  analyser(slot: string): AnalyserNode | undefined {
    return this.tracks.get(slot)?.analyser;
  }

  setTempo(bpm: number): void {
    this.stepSeconds = stepDuration(bpm);
    const time = Math.min(1.9, this.fx.delaySteps * this.stepSeconds);
    this.delay.delayTime.setTargetAtTime(time, this.ctx.currentTime, 0.05);
    this.delayPong.delayTime.setTargetAtTime(2 * time, this.ctx.currentTime, 0.05);
  }

  /** Follows the engine: master filter, sends, wobble, crackle and every track's params. */
  update(state: RenderState, time: number): void {
    this.swing = state.swing;
    const { fx } = this;
    const { globals, macros } = state;
    const t = Math.max(time, this.ctx.currentTime);
    this.filter.frequency.setTargetAtTime(
      expLerp(fx.filter[0], fx.filter[1], globals.brightness),
      t,
      0.2,
    );
    this.reverbBus.gain.setTargetAtTime(lerp(fx.reverb[0], fx.reverb[1], globals.space), t, 0.3);
    this.delayBus.gain.setTargetAtTime(lerp(fx.delay[0], fx.delay[1], globals.space), t, 0.3);
    const wobble = fx.wobble ? lerp(fx.wobble[0], fx.wobble[1], macros.texture) : 0;
    this.wobbleDrift.gain.setTargetAtTime(wobble, t, 0.5);
    this.wobbleFlutter.gain.setTargetAtTime(wobble * 0.15, t, 0.5);
    const crackle = fx.crackle ? lerp(fx.crackle[0], fx.crackle[1], macros.variation) : 0;
    this.crackle.gain.setTargetAtTime(crackle, t, 0.5);

    for (const { slot, params } of state.tracks) {
      const chain = this.tracks.get(slot);
      if (!chain) continue;
      chain.params = { ...params };
      chain.filter.frequency.setTargetAtTime(cutoffHz(params.cutoff, chain.filterRange), t, GLIDE);
      chain.filter.Q.setTargetAtTime(resonanceQ(params.reso), t, GLIDE);
      const drive = clamp(params.drive) ** 2;
      chain.dry.gain.setTargetAtTime(1 - drive, t, GLIDE);
      chain.wet.gain.setTargetAtTime(drive / Math.sqrt(1 + drive * MAX_DRIVE), t, GLIDE);
      chain.level.gain.setTargetAtTime(chain.patchGain * levelGain(params.level), t, GLIDE);
      chain.pan.pan.setTargetAtTime(panValue(params.pan), t, GLIDE);
      chain.reverb.gain.setTargetAtTime(sendGain(params.sendReverb), t, GLIDE);
      chain.delay.gain.setTargetAtTime(sendGain(params.sendDelay), t, GLIDE);
    }
  }

  /**
   * Plays the events of one step. `gridTime` is the unswung step time; swing,
   * micro timing, retrigs and humanizing are applied here.
   */
  schedule(events: readonly NoteEvent[], gridTime: number, stepSeconds = this.stepSeconds): void {
    const humanize = this.fx.humanize ?? 0;
    for (const ev of events) {
      if (ev.fx) {
        if (this.muted.has(ev.part)) continue;
        const at = gridTime + swingOffset(ev.step, this.swing, stepSeconds);
        this.perf.trigger(ev.fx, at, ev.durSteps * stepSeconds, ev.vel, stepSeconds);
        continue;
      }
      const chain = this.tracks.get(ev.part);
      if (!chain) continue;
      let time =
        gridTime + swingOffset(ev.step, this.swing, stepSeconds) + (ev.micro ?? 0) * stepSeconds;
      if (humanize > 0) time += ((humanizeOf(ev) * 2 - 1) * humanize) / 1000;
      const params = ev.params ?? chain.params;
      const duration = ev.durSteps * stepSeconds;
      const r = ev.retrig;
      if (!r || r.count <= 1) {
        chain.instrument.play(ev, Math.max(time, this.ctx.currentTime), duration, params);
        continue;
      }
      const gap = Math.max(0.01, r.rate * stepSeconds);
      for (let i = 0; i < r.count; i++) {
        const slope = 1 + r.curve * (i / (r.count - 1) - 0.5);
        const hit = { ...ev, vel: clamp(ev.vel * slope, 0.05, 1) };
        const at = Math.max(time + i * gap, this.ctx.currentTime);
        chain.instrument.play(hit, at, Math.min(duration, gap), params);
      }
    }
  }

  /** Fades out and disconnects everything. */
  dispose(): void {
    const t = this.ctx.currentTime;
    this.output.gain.setTargetAtTime(0, t, 0.05);
    if ('close' in this.ctx) setTimeout(() => this.output.disconnect(), 300);
  }

  private createChain(m: TrackMachine): TrackChain {
    const { ctx } = this;
    const instrument = this.createInstrument(m.machine);
    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    const dry = ctx.createGain();
    const pre = ctx.createGain();
    pre.gain.value = 1 + MAX_DRIVE;
    const shaper = ctx.createWaveShaper();
    shaper.curve = this.driveCurve;
    const wet = ctx.createGain();
    wet.gain.value = 0;
    const level = ctx.createGain();
    const mute = ctx.createGain();
    mute.gain.value = this.muted.has(m.slot) ? 0 : 1;
    const pan = ctx.createStereoPanner();
    const reverb = ctx.createGain();
    const delay = ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;

    instrument.output.connect(filter);
    filter.connect(dry).connect(level);
    filter.connect(pre).connect(shaper).connect(wet).connect(level);
    level.connect(mute).connect(pan);
    pan.connect(this.mixBus);
    pan.connect(reverb).connect(this.reverbBus);
    pan.connect(delay).connect(this.delayBus);
    pan.connect(analyser);

    const chain: TrackChain = {
      machineId: m.machineId,
      instrument,
      filter,
      dry,
      wet,
      level,
      mute,
      pan,
      reverb,
      delay,
      analyser,
      patchGain: m.machine.patch.gain * mixOf(m.machine),
      filterRange: m.machine.filter,
      params: neutralParams(),
    };
    // Start from neutral values; the next `update` glides to the real ones.
    const p = chain.params;
    filter.frequency.value = cutoffHz(p.cutoff, chain.filterRange);
    filter.Q.value = resonanceQ(p.reso);
    level.gain.value = chain.patchGain * levelGain(p.level);
    reverb.gain.value = sendGain(p.sendReverb);
    delay.gain.value = sendGain(p.sendDelay);
    return chain;
  }

  private createInstrument(machine: Machine): Instrument {
    const { patch } = machine;
    switch (patch.type) {
      case 'pulse':
      case 'osc':
        return new TonalInstrument(this.ctx, patch, this.waves, this.wobble);
      case 'fm':
        return new FmInstrument(this.ctx, patch, this.wobble);
      case 'pad':
        return new PadInstrument(this.ctx, patch, this.wobble);
      case 'organ':
        return new OrganInstrument(this.ctx, patch, this.wobble);
      case 'drum':
        return new DrumMachine(this.ctx, this.noise, patch.voice, patch.flavor);
    }
  }

  /** Swaps in a new impulse response when a style wants a longer or shorter tail. */
  private setReverbLength(seconds: number): void {
    if (seconds === this.reverbSeconds) return;
    this.reverbSeconds = seconds;
    const next = this.ctx.createConvolver();
    next.buffer = createImpulse(this.ctx, seconds);
    this.reverbIn.connect(next).connect(this.reverbReturn);
    const old = this.convolver;
    this.reverbIn.disconnect(old);
    this.convolver = next;
    // Let the old tail ring out before dropping it.
    if ('close' in this.ctx) setTimeout(() => old.disconnect(), seconds * 1000);
  }
}
