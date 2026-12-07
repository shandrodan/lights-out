import { device } from "@shared/device";
import manifest from "./appmeta/manifest.json";

/**
 * Lights Out: a racing-style five-light reaction game.
 *
 * Every motion is played by the firmware from src/animations/*.anim (baked from the v1 prototype by
 * tools/build-anims.mjs). This script only picks which section plays when, times the random hold before lights
 * out, and measures the reaction. Layers on the front screen:
 *   bg   z0  lights.anim "waiting" loop
 *   fx    z1  lights.anim "start" (flag wipe overlay → gantry → five lights)
 *   still z2  lights.anim "lit0".."lit5", the frozen gantry at lights out or a jump start. Its own element: the
 *             firmware ignores a redraw of "fx" that only changes the section, so the lamps would stay lit.
 *   top   z3  lights.anim "jump" overlay
 *   r0…   z4  glyphs.anim, the result time
 */

const APP = manifest.id;
const LIGHTS = "animations/lights.anim";
const GLYPHS = "animations/glyphs.anim";

/** From the start of the "start" section (tokens.json). */
const WIPE_MS = 1100;
const FIRST_LIGHT_MS = WIPE_MS + 1000;
const FIFTH_LIT_MS = FIRST_LIGHT_MS + 4000 + 90;
const HOLD_MIN_MS = 200;
const HOLD_MAX_MS = 3000;
const JUMP_MS = 1920;
/** No press this long after lights out: back to waiting. */
const GIVE_UP_MS = 10000;
const BEST_KEY = "best";

type Element = Record<string, unknown> & { id: string };
type State = "waiting" | "wipe" | "lights" | "go" | "result" | "jump";

const anim = (id: string, section: string, z: number, extra: Record<string, unknown> = {}): Element => ({
  id,
  type: "animation",
  path: LIGHTS,
  section,
  loop: false,
  x: 0,
  y: 0,
  align: "top_left",
  z_index: z,
  ...extra,
});


/** The result as the prototype's result(): "0.214" in 6×11 digits from x 19, y 3, gap 1, then a grey "s". */
function resultElements(ms: number, best: boolean): Element[] {
  const text = (Math.min(ms, 9999) / 1000).toFixed(3);
  const elements: Element[] = [];
  let x = 19;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] === "." ? "dot" : text[i];
    elements.push({ id: `r${i}`, type: "animation", path: GLYPHS, section: `${best ? "g" : "w"}${c}`, loop: false, x, y: 3, align: "top_left", z_index: 4 });
    x += (c === "dot" ? 2 : 6) + 1;
  }
  elements.push({ id: "rs", type: "animation", path: GLYPHS, section: "unit", loop: false, x: 19 + 32, y: 9, align: "top_left", z_index: 4 });
  return elements;
}

function main(): void {
  let state: State = "waiting";
  let stopped = false;
  /** When the "start" section began playing (bar clock, ms). */
  let startedAt = 0;
  /** When the lights-out frame was on screen. */
  let goAt = 0;
  let goSentAt = 0;
  let best = Number(localStorage.getItem(BEST_KEY) ?? "") || 0;
  /** A key whose `press` already acted: its `short` on release is ignored. */
  let swallow: string | null = null;
  let timers: ReturnType<typeof setTimeout>[] = [];
  /** Bumped on every state change so late async steps of an old round do nothing. */
  let round = 0;

  const report = (err: unknown) => console.error(`${APP}: ${err instanceof Error ? err.message : String(err)}`);

  // Draw requests run strictly one after another, in the order the game makes them.
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = (step: () => Promise<unknown>) => {
    queue = queue.then(step).catch(report);
    return queue;
  };
  /** Ids on screen now: the firmware refuses to clear an id that is not there. */
  const shown = new Set<string>();
  const draw = (elements: Element[]) => {
    for (const e of elements) shown.add(e.id);
    return enqueue(() => device.DisplayDraw({ application_name: APP, priority: 50, elements } as never));
  };
  const clear = (ids: string[]) => {
    const present = ids.filter((id) => shown.has(id));
    for (const id of present) shown.delete(id);
    if (present.length === 0) return queue;
    return enqueue(() => device.DisplayClear({ application_name: APP, element_ids: present } as never));
  };

  const later = (ms: number, fn: () => void) => {
    const id = setTimeout(() => {
      timers = timers.filter((t) => t !== id);
      if (!stopped) fn();
    }, ms);
    timers.push(id);
  };
  const cancelTimers = () => {
    for (const t of timers) clearTimeout(t);
    timers = [];
  };

  /** Which of the five lamps are lit, ms after the start section began. */
  const litAt = (elapsed: number) => (elapsed < FIRST_LIGHT_MS ? 0 : Math.min(5, Math.floor((elapsed - FIRST_LIGHT_MS) / 1000) + 1));

  /** Waiting: START and the signal. Everything else is taken away under it. */
  function toWaiting(): void {
    round++;
    cancelTimers();
    state = "waiting";
    // Clear everything (also right after a short Back, which clears the screen itself on firmware 1.3.1),
    // then start the waiting loop from its first frame.
    shown.clear();
    void enqueue(() => device.DisplayClear({ application_name: APP } as never));
    void draw([anim("bg", "waiting", 0, { loop: true })]);
  }

  function begin(): void {
    const my = ++round;
    cancelTimers();
    state = "wipe";
    startedAt = Date.now();
    void draw([anim("fx", "start", 1)]).then(() => {
      if (my !== round) return;
      // Timing from the moment the bar took the request: the firmware plays the section from there.
      startedAt = Date.now();
      later(WIPE_MS, () => {
        if (my !== round) return;
        state = "lights";
        void clear(["bg"]); // hidden under the opaque gantry from here on
      });
      const hold = HOLD_MIN_MS + Math.random() * (HOLD_MAX_MS - HOLD_MIN_MS);
      later(FIFTH_LIT_MS + hold, () => lightsOut(my));
    });
  }

  function lightsOut(my: number): void {
    if (my !== round || state !== "lights") return;
    state = "go";
    goSentAt = Date.now();
    goAt = 0;
    const drawn = draw([anim("still", "lit0", 2)]);
    void clear(["fx"]);
    void drawn.then(() => {
      if (my !== round) return;
      goAt = Date.now(); // the lights-out frame has reached the screen
      later(GIVE_UP_MS, () => {
        if (my === round && state === "go") toWaiting();
      });
    });
  }

  function jump(): void {
    round++;
    cancelTimers();
    state = "jump";
    const lit = litAt(Date.now() - startedAt);
    // Freeze the lamps that were lit and sweep the yellow over them, in one request.
    void draw([anim("still", `lit${lit}`, 2), anim("top", "jump", 3)]);
    void clear(["fx"]);
    const my = round;
    later(JUMP_MS, () => {
      if (my === round) toWaiting();
    });
  }

  function stopClock(): void {
    const ms = Math.max(0, Date.now() - (goAt || goSentAt));
    round++;
    cancelTimers();
    state = "result";
    const isBest = best === 0 || ms < best;
    if (isBest) {
      best = ms;
      try {
        localStorage.setItem(BEST_KEY, String(ms));
      } catch (err) {
        report(err);
      }
    }
    void clear(["fx", "still", "bg", "top"]);
    void draw(resultElements(ms, isBest));
    if (isBest) {
      // Green for 2 s (the "g" sections hold green until then), then the normal white result.
      // Queued in the firmware with await_previous_end, so the switch lands exactly at 2 s with no JS timer.
      void draw(
        resultElements(ms, false)
          .filter((e) => e.id !== "rs")
          .map((e) => ({ ...e, section: `h${String(e.section).slice(1)}`, loop: true, await_previous_end: true })),
      );
    }
    console.log(`${APP}: reaction ${ms} ms${isBest ? " (best)" : ""}`);
  }

  function quit(): void {
    stopped = true;
    round++;
    cancelTimers();
    setTimeout(unbind, 0);
  }

  const unbind = listen("input", (event) => {
    if (stopped) return;
    const key = event.key;
    const action = event.action;
    if (key === "encoder") return;

    if (key === "back") {
      if (action !== "short") return;
      if (state === "waiting" || state === "result") quit();
      else toWaiting();
      return;
    }
    if (key !== "start" && key !== "ok") return;

    if (action === "short" && swallow === key) {
      swallow = null;
      return;
    }

    // The reaction: the key going down counts, not its release.
    if (action === "press") {
      if (state === "lights") {
        swallow = key;
        jump();
      } else if (state === "go") {
        swallow = key;
        stopClock();
      }
      return;
    }
    if (action !== "short") return;
    if (state === "waiting") begin();
    else if (state === "result") toWaiting();
  });

  toWaiting();
}

main();
