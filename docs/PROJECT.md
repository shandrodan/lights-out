# Lights Out: project spec

A racing-style five-light reaction game for the BUSY Bar front screen (72 × 16). Five red lights come on one per
second, hold for a random time, then go out together. Press Start as fast as you can. Press before they go out and
it's a jump start.

The design source is the canvas prototype in the home repo, `prototype/lights-out/v1/` (SPEC.md, tokens.json,
glyphs.json, index.html). This app reproduces it pixel for pixel.

## Screens

| State | Screen | Next |
| --- | --- | --- |
| Waiting | Pixel-art `START`, green signal triangle with waves rippling out (2.4 s loop) | Start → flag wipe |
| Flag wipe | Chequered flag sweeps right → left over the still-moving waiting screen (1.1 s) | automatic |
| Empty gantry | Five unlit pods as `#1A1A1A` rings (1 s) | automatic |
| Lights 1…5 | One red light per second, each warming up in 90 ms | random hold 200–3000 ms |
| Lights out (GO) | All five off at once; the clock starts | Start → result |
| Result | Seconds in heavy 6 × 11 digits, grey `s`; fades in over 160 ms | Start → waiting, Back → exit |
| New personal best | Result digits green for 2 s, then white | as Result |
| Jump start | Yellow sweeps in from both edges over the lamps, then `JUMP` emerges (1.92 s) | automatic → waiting |

## Controls

| Control | Waiting | Flag wipe | Lights | Lights out | Result | Jump |
| --- | --- | --- | --- | --- | --- | --- |
| Start (or wheel press) | begin | ignored | jump start | stop the clock | back to waiting | ignored |
| Back (short) | exit | abort → waiting | abort → waiting | abort → waiting | exit | abort → waiting |

The reaction counts the key going down (`press`), not its release; the `short` that follows is ignored.

## Settings

None.

## MVP scope

Everything in the v1 spec: all states, all motion, personal best kept between launches.

## Out of scope

Back-screen design (the bar mirrors the front), sounds, leaderboards, settings.

## Technical notes

- **Motion is played by the firmware.** JS redraws at about 3.5 fps, so all motion is baked into
  `src/animations/lights.anim` and `glyphs.anim` by `node tools/build-anims.mjs`, which runs the prototype's own
  drawing code on a software canvas (within ±2/255 of Chrome's canvas) and encodes with a port of the firmware's
  `seq2anim.py` (`tools/bicycle.mjs`). JS only switches sections on events.
- **Frame timing.** Files ask for 60 fps (16 ms per frame, the fastest the timer takes). Measured on the emulator, a
  frame really lasts about 19.6 ms, so the prototype is sampled every `PLAY_MS = 19.6` ms. Measured result: lights
  1.0 s apart (±20 ms). Re-measure on hardware (see README).
- **Layers.** `bg` (z0) the waiting loop; `fx` (z1) the start sequence; `still` (z2) the frozen `lit0`…`lit5`
  gantry (its own element: the firmware ignores a redraw of `fx` that only changes the section); `top` (z3) the
  jump alert; `r0`…`r4`, `rs` (z4) the result glyphs. The flag wipe and the jump sweep are alpha overlays, so the
  waves keep moving under the flag and the lit lamps stay under the yellow, as in the prototype.
- **Timing the game.** The firmware plays wipe → gantry → lights from the moment the bar accepts the draw. JS starts
  its timers then: the hold (200–3000 ms, uniform) starts when the fifth lamp is fully lit (6.19 s). The clock
  starts when the lights-out draw request returns, and stops at the Start `press` event.
- **Personal best** is kept in `localStorage` (`best`, ms); one write per new best.
- **New best green → white** is queued in the firmware (`await_previous_end`), with no JS timer.
- Presses during the 1.1 s flag wipe are ignored. No press within 10 s of lights out → back to waiting. Times are
  shown up to 9.999 s.
- Peak heap is 64 of 128 KiB. Runs on firmware 1.4.1 and 1.3.1 (`api_version` 27.14.0).

## Open questions

- Confirm `PLAY_MS` (19.6 ms per frame) on a BUSY Bar; the emulator models device speed but hardware has the last word.
- The flag's lit share peaks at 100 % for a moment; check it for glare on the device.
