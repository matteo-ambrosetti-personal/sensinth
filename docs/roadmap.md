# Roadmap

## Phase 0: scaffold (done)

pnpm workspace, strict TypeScript, Vite, Vitest, ESLint, Prettier, CI and a GitHub Pages deploy.
The Pages deploy needs enabling once: _Settings → Pages → Source: GitHub Actions_.

## Phase 1: first sound from simulated sensors (done)

The `core` engine (signal processing, mapping, theory, composer), the `audio` renderer, the
Chiptune style, simulated sensors and the first UI.

## Phase 2: phone sensors (done, pending a field test)

Browser adapters in `apps/web/src/sensors`, each a switch in the Sources panel:

| Source          | Channels (kind)                                               | Notes                                                             |
| --------------- | ------------------------------------------------------------- | ----------------------------------------------------------------- |
| Motion & tilt   | shake (`motion.accel`), spin, tilt, roll, compass (`heading`) | `devicemotion` / `deviceorientation`; no prompt on Android        |
| Microphone      | loudness (`sound.level`), brightness (`sound.brightness`)     | Echo cancellation on; onsets during our own drum hits are ignored |
| Camera          | brightness (`camera.luma`), color (`camera.hue`), movement    | Rear camera, 32×24 thumbnail at 12 fps; stands in for light       |
| Location        | speed (`geo.speed`), altitude                                 | The place (≈500 m cell) picks the key of each new piece           |
| Clock & battery | daylight (`time.daylight`), battery                           | Always available                                                  |
| Light sensor    | lux (`light`)                                                 | Only when Chrome's Generic Sensor Extra Classes flag is on        |
| Simulated       | ten fake channels                                             | Default on computers                                              |
| Replay          | whatever was recorded                                         | Load a recording made with _Record sensors_                       |

Defaults: phones start with Motion & tilt plus Clock & battery; computers start with Simulated.
Sources that show a permission prompt (microphone, camera, location) are only restored on reload
when the permission is already granted; otherwise they wait for a tap.

**Done when:** shaking the phone raises the energy, covering the camera darkens the sound, and a
recorded walk replays on desktop. The browser tests cover the first and third with synthetic
motion events and recordings; the camera mapping is unit-tested. A walk with a real phone is the
remaining check.

## Phase 3: styles, apps and the Sensor lab (done)

- **Ambient:** a drone under slow pads, a sparse pentatonic bell melody, deep reverb, and a soft
  rim pulse only at high energy.
- **Lo-fi:** swung boom-bap drums, electric-piano 7th and 9th chords, sub bass, vinyl crackle,
  tape wobble and humanized timing.
- New instruments: two-operator FM (keys, bells), detuned pads, a lo-fi drum kit.
- **Sensor lab:** one sensor at a time, raw and processed, with solo.
- **Android app** (Capacitor) with a native plugin for light, pressure, temperature and humidity,
  built by CI and published as the _Sensinth for Android (latest)_ release.
- **Mac:** installable web app; Pointer & keys source; WebKit (Safari engine) browser tests in CI.

Lo-fi chords stay diatonic: a borrowed iv chord would break the "every note in key" guarantee and
needs a notion of temporary scales first (Phase 3.6 added them, as chord scales).

## Phase 3.5: sensor-driven tracks (done)

Sensors used to nudge a fixed base: every style had fixed patterns and sounds, and with every
sensor off the music sounded almost the same. Now the sensors write the music:

- **No sensor, no music.** Play needs a source; the music starts once a channel sends.
- **Genome:** a fingerprint of the sensors, through a hash chain, writes each 16-bar section:
  machines, tracks, patterns, lengths, routings, modes, chord rate, swing. A new scene (another
  place, another light or colour, a sensor switched on or off) rewrites it early.
- **Every phrase mutates**, seeded by the fine fingerprint: one digit of difference in a reading
  gives a different phrase, and frozen sensors still never repeat.
- **Elektron-style tracks:** per-track length and speed (polymeter), trig conditions,
  probabilities, micro timing, retrigs, parameter locks and an LFO per track.
- **Modulation matrix:** sensors, dials, LFOs, chaos maps and track hits modulate every track
  param, LFO rates and depths, chaos rates and global tension, brightness, swing and space, with
  feedback loops. Every sensor has at least two strong routes.
- **Styles are palettes** of machines, modes, lengths and limits.
- **Per-track audio:** filter, drive, level, pan, sends, analyser and mute per track; parametric
  drum voices.
- **UI:** a Tracks panel (scope, step grid, live params, mute per track), a Modulation panel with
  live routes, and a genome card.

Tests check that a 2% difference in one sensor changes most bars, that frozen sensors never repeat
a phrase over 128 bars, that there is silence without sensors, determinism, and the harmony rules
for every palette.

## Phase 3.6: more styles, Free mode, triggered effects (done)

- **Play** sits in the scope's corner, so the trace runs unbroken.
- **Seven new styles:** Hip-hop, Jazz, Blues, Techno / acid, Synthwave, Drum & bass and Minimal
  (Reich-like phasing).
- **Chord-scale harmony:** a chord can bring its own scale (V7 over Mixolydian, ii∅ over Locrian,
  V7♭9 over Phrygian dominant, …), so blues and jazz leave the key while every note still fits
  the chord that plays. Forms (12-bar blues, ii–V–I, turnarounds) are picked by brightness, with
  tritone substitutions under tension. Blue notes: blues and hip-hop leads may bend to ♭3 or ♭5
  on weak steps and resolve by a semitone.
- **New sound abilities:** glide (acid slides, 808s), a per-note filter envelope with accents, a
  pitch envelope, a drawbar organ, tremolo, and ride, crash, cowbell and brush drum voices.
  Rhythm templates: four on the floor, offbeat, backbeat, breakbeats, walking bass, the jazz ride
  figure, Charleston comping, pulses and slides.
- **Free mode:** no style; the sensors pick instruments from every style, any mode, any structure
  and the effects preset, while harmony and the grid hold.
- **Triggered effects:** stutter, tape stop, vinyl brake, riser, filter dive, reverb wash, dub
  throw, bit crush, gate chop and ring mod on the whole mix, fired by sensor events (a shake
  stutters, a clap washes, the lid closing stops the tape), by the song's structure (a riser into
  a new scene, a stutter or brake at a section's end) and by an Elektron-style FX lane.

## Phase 3.7: the Flow page (done)

A third mode next to Play and the Sensor lab draws the whole signal path, live: every sensor's raw
reading beside what processing makes of it, the links from each sensor to the dials, the genome,
the tracks and the effects, the modulators (dials, song values, LFOs, chaos), each track with its
scope, level, pan and sends, and the reverb, delay, effects bus and master. Link width shows a
route's strength, brightness and moving dots what passes now, dashes a route that pulls down.
Hovering or tapping a sensor or track lights its whole path; on a phone the cards stack and the
picked sensor's links run down the side.

## Phase 3.8: every sensor (done, pending a test on real hardware)

- **Android app:** every sensor the phone has (on a Galaxy S23: light, pressure, proximity,
  magnetic field, steps, significant motion, Samsung's own sensors including the hall sensor),
  plus battery temperature, voltage, current and power, charging, thermal headroom, Wi-Fi signal,
  screen brightness and media volume, batched to the page every 50 ms.
- **Mac app** (`apps/mac`, released as _Sensinth for Mac (latest)_): the lid angle, ambient
  light, chip and battery temperatures, power, thermal state, CPU, memory, idle time, network,
  Wi-Fi and Bluetooth, and, with the admin password, the accelerometer and gyroscope.
- **Browser:** the MacBook lid over WebHID, CPU pressure, game controllers, MIDI controllers and
  press force.
- About 25 new sensor kinds with default dials, triggers and effects.

The native readers are built and tested in CI with fake bridges; the real sensors need a try on a
Mac and an S23. Fan speed (it needs the SMC) is not read.

## Phase 3.9: deterministic mode, first take (replaced)

The first deterministic mode made every input proportional and played each key as a note. It was
not what was wanted, and 3.10 replaces it.

## Phase 3.10: a looping song your inputs edit (done)

- **Deterministic** in the Style panel: the seed writes a song that loops (2–16 bars) while
  nothing changes; every key and sensor edits it its own fixed way, from the next bar, and edits
  combine in any order.
- Settings: what pressing the same key again does (toggles, adds up, counts once) and how
  sensors act (zones or steps).
- The Song panel lists the changes in effect and what every key does.
- **Keyboard** is its own source, apart from the pointer.
- A browser on a Mac says why it can't read the tilt and links to the Mac app; the Mac app's
  left–right tilt no longer jumps around ±180° on a Mac lying flat.

## Phase 3.11: your own input map, start over, background play (done, pending a phone test)

- **Deterministic options:** _Instruments_ can change or stay the seed's; **What each input
  does** lets you give any key, group of keys, controller, sudden change or sensor another effect
  (or none) on the tracks you pick, and its own repeat or zones/steps. Saved on the device.
- **Start over** next to Play: a new piece from the top; in deterministic mode the seed's own
  song with every change undone.
- Picking a style sets its suggested tempo.
- **Android:** the music keeps playing with the screen off or another app in front, through a
  media foreground service with a Stop notification and a wake lock; the phone's sensors keep
  reading while it plays.

## Phase 3.12: a console you can watch, sensors that share, music that drifts (done)

- **The screen:** a Pocket Operator–style pixel scene per style at the top of the page, with a
  figure for each track (the hero jumps on the kick, the drummer rides the cymbal, the crowd
  raises its hands on the clap…), the effects on the whole picture and a wipe at every new
  section.
- **Sensors share out the music:** ten areas in five domains (rhythm, harmony, sound, space,
  motion) are dealt to the sources that are on, then to their sensors. One source alone drives
  everything; several each get their own part. **Who drives what** shows it.
- **Slow drift:** sections evolve the music instead of rewriting it, with a drift profile per
  style, and **Drift** graphs how far each track has come.
- **Deterministic mode you can follow:** a box on the screen says what an input will do and at
  which bar, pending changes and zone meters in the Song panel, zones counted from Play,
  _Sensors: off_, number keys past the last track do nothing, an optional reproducible
  **Evolve**, identical loop passes and a clock that catches up after a stall.
- **An amber terminal look:** warm black glass, shades of one amber, readable type, colour only for
  tracks and areas; each page with its own panels and no gaps between them.
- **Fixes** from a code review: chords at section starts, stale harmony inputs, the scene riser,
  the style picked while waiting, views that changed after they were handed out, mutations that
  broke four on the floor or moved routes onto the FX lane, a double Play, mutes left on another
  instrument, mouse clicks counted as hard presses, menus that swallowed keys, Flow's stale LFO
  rows.

## Phase 3.13: whole pieces, a playlist, and a mix to listen to for hours (done)

Made to be left on while working.

- **A piece has a form.** With the playlist on, a piece lasts three to five minutes: an intro
  that brings the band in, the riff, then voice, solo and break sections, an outro and a last
  chord. The sensors' dials choose each next section (busy sensors the riff, bright ones the
  voice, restless ones a solo, calm ones a break); the riff and the voice come back to their
  themes; a new scene waits for the phrase and cuts to a section of another kind.
- **The playlist.** After the last chord a new piece starts from scratch, seeded by the chain
  of readings the last one ended on: in your style, or in a style and at a tempo the sensors
  pick.
- **The last three pieces are kept**, each with its recording and a diagram of what every sensor
  did in it, bar by bar. A fourth replaces the oldest.
- **What each sensor does**, in words, with a bar that fills while each link is at work.
- **The mix.** Each kind of track has its place (the basses played 8 to 10 dB over the chords
  and the leads), the low end is leaner, reverb and delay stay out of it, the delay is a
  ping-pong, pads and detuned pairs are spread, and every style plays about as loud (within
  2.3 dB over 32 bars of each; it was 9 dB).
- **The clock ticks from a worker**, so the music keeps time in a background tab.
- **The screen.** Every piece has its own palette, weather, hour and passing visitor; a section's
  name comes up with the sensor that chose it; a light falls on whoever is put forward and
  resting players sit out; what a sensor just did is written out; each live sensor has a meter.

**Not done:** the Android app cannot save a file from the page (the recording plays inside the
app; _Record sensors_ has the same limit). The Mac app saves to Downloads.

## Phase 3.14: easier to listen to for hours (done)

Whole pieces, measured in every style, showed why the music tired the ear: chords were picked one
at a time and almost never came back, tunes slid about with the sensors, an effect hit the whole
mix every four seconds or so, and the top was hard.

- **Chords go round.** A piece has a four-chord progression that the riff, the solos, the break
  and the outro share, and the voice has its own. Tension can bend its second half once a section.
  A new scene in a piece moves the key by a fifth, not anywhere.
- **Tunes keep their shape.** Patterns line up again at every phrase (Minimal still drifts), a
  tune holds its register through a phrase, and it takes breaths.
- **Effects are rare.** The first shake or clap is answered at once; repeated ones less and less,
  until it has been quiet for a while. Rolls close phrases instead of running through them.
- **A softer top.** High notes are quieter and rounder, tunes stay below C6 where they can,
  resonance is halved, and the mix dips a little around 3 kHz.

## Phase 4: Pico sensor node

The SensorLink protocol (`docs/sensorlink-protocol.md`) and MicroPython firmware for the Pico W /
Pico 2 W: internal temperature, BME280 (temperature, humidity, pressure), BH1750 (light) and ADC
inputs, over Bluetooth LE (Web Bluetooth into the app) and USB serial. Done when Pico sensors
appear in the app and are routed with no code change.

## Phase 5: Raspberry Pi host

A headless Node host that reuses `core` and `audio`, reads the Pico over USB serial and I2C
sensors directly, and starts on boot.

## Later

Recording the music to an audio file and sharing it, arrangement changes (breaks, builds),
MIDI out, editing a genome by hand (locking a track you like), playing with the screen off (a foreground service
in the Android app), a mapping editor, several devices playing in sync.

## Known limits of phone browsers

- Chrome on Android hides the ambient light sensor and magnetometer behind a flag and does not
  expose the barometer at all. The Android app reads them natively; in the browser the camera
  stands in for light.
- The microphone hears the phone's own speaker. Echo cancellation and the drum-hit gate reduce
  this; headphones remove it.
- Sensors and audio stop when the screen turns off. The web app holds a screen wake lock while
  playing; the Android app keeps the screen on while open.
