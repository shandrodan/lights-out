#!/usr/bin/env node
// Bakes the Lights Out v1 prototype into firmware animation files.
//
//   node tools/build-anims.mjs            writes src/animations/*.anim
//   node tools/build-anims.mjs --preview  also writes previews/<section>.png (10x LED look, frames left to right)
//
// JS on BUSY Bar redraws at about 3.5 fps, so every motion of the prototype is played by the firmware from .anim
// files instead, and the app only picks which section plays when. The drawing code in the middle of this file is
// the prototype's own (prototype/lights-out/v1/index.html, bottom <script>), unchanged apart from `surface()`,
// which is a small software canvas here: fillRect with fractional edges gives the same partial-brightness edge
// pixels as the browser canvas, so the motion glides between LEDs the same way.
//
// Timing: the firmware's animation timer asks for a frame every floor(1000 / fps) ms (16 ms at fps 60, the
// fastest useful rate: LVGL refreshes every 16 ms). Measured on BUSY Bar Emulator (firmware 1.4.1, modelled device
// speed), a 16 ms frame really stays on screen about 19.6 ms (the timer fires on the firmware's scheduler ticks):
// 60 fps played the lights at 1.23 s apart instead of 1 s. So frames are requested at fps 60 and the prototype is
// sampled every PLAY_MS = 19.6 ms of real time, which makes every duration in the spec play at its real length.
// Re-measure PLAY_MS on a BUSY Bar (see README) and change it here if the hardware differs.
//
// No dependencies: Node 18+ only.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { encodeAnim, decodeAnim } from "./bicycle.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FPS = 60;
const PLAY_MS = Number(process.env.PLAY_MS || 19.6);

// ------------------------------------------------------------------ software canvas (stands in for <canvas>)

function parseColor(c) {
  let h = c.slice(1);
  if (h.length === 3) h = [...h].map((x) => x + x).join("");
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
}

/** A 72×16 (or any size) RGBA canvas with the 2D-context calls the prototype uses. Stores premultiplied 8-bit. */
function makeCtx(w, h, transparent) {
  const px = new Uint8ClampedArray(w * h * 4); // premultiplied
  const ctx = {
    fillStyle: "#000000",
    fillRect(x, y, rw, rh) {
      if (rw < 0) { x += rw; rw = -rw; }
      if (rh < 0) { y += rh; rh = -rh; }
      const [r, g, b] = parseColor(ctx.fillStyle);
      const x0 = Math.max(0, Math.floor(x)), x1 = Math.min(w, Math.ceil(x + rw));
      const y0 = Math.max(0, Math.floor(y)), y1 = Math.min(h, Math.ceil(y + rh));
      for (let yy = y0; yy < y1; yy++) {
        const cy = Math.min(yy + 1, y + rh) - Math.max(yy, y);
        if (cy <= 0) continue;
        for (let xx = x0; xx < x1; xx++) {
          const cx = Math.min(xx + 1, x + rw) - Math.max(xx, x);
          if (cx <= 0) continue;
          const cov = Math.round(Math.min(1, cx * cy) * 255);
          if (!cov) continue;
          const o = (yy * w + xx) * 4, inv = 255 - cov;
          px[o] = Math.floor((r * cov + px[o] * inv) / 255);
          px[o + 1] = Math.floor((g * cov + px[o + 1] * inv) / 255);
          px[o + 2] = Math.floor((b * cov + px[o + 2] * inv) / 255);
          px[o + 3] = Math.floor((255 * cov + px[o + 3] * inv) / 255);
        }
      }
    },
    getImageData(x, y, gw, gh) {
      const data = new Uint8ClampedArray(gw * gh * 4);
      for (let i = 0; i < gw * gh; i++) {
        const o = i * 4, a = px[o + 3];
        data[o + 3] = a;
        if (a) for (let c = 0; c < 3; c++) data[o + c] = Math.round((px[o + c] * 255) / a);
      }
      return { data, width: gw, height: gh };
    },
    putImageData(img) {
      const d = img.data;
      for (let i = 0; i < w * h; i++) {
        const o = i * 4, a = d[o + 3];
        for (let c = 0; c < 3; c++) px[o + c] = Math.round((d[o + c] * a) / 255);
        px[o + 3] = a;
      }
    },
  };
  if (!transparent) { ctx.fillStyle = "#000"; ctx.fillRect(0, 0, w, h); }
  return ctx;
}

const SPEC = { w: 72, h: 16 };

/** The prototype's surface() API on the software canvas. `transparent` starts it see-through (for overlays). */
function surface(transparent = false, W = SPEC.w, H = SPEC.h) {
  const ctx = makeCtx(W, H, transparent);
  const api = {
    w: W, h: H, ctx,
    px(x, y, col) { ctx.fillStyle = col; ctx.fillRect(x | 0, y | 0, 1, 1); },
    rect(x, y, w, h, col) { ctx.fillStyle = col; ctx.fillRect(x | 0, y | 0, w | 0, h | 0); },
    sprite(rows, x, y, pal) { rows.forEach((r, j) => [...r].forEach((ch, i) => { if (ch !== "." && pal[ch]) api.px(x + i, y + j, pal[ch]); })); },
    disc(cx, cy, d, col) { // filled circle on the pixel grid, d = diameter
      const r = d / 2; for (let y = 0; y < d; y++) for (let x = 0; x < d; x++) { const dx = x + .5 - r, dy = y + .5 - r; if (dx * dx + dy * dy <= r * r + .3) api.px(cx + x, cy + y, col); } },
    ring(cx, cy, d, col) { const r = d / 2; for (let y = 0; y < d; y++) for (let x = 0; x < d; x++) { const dx = x + .5 - r, dy = y + .5 - r, q = dx * dx + dy * dy; if (q <= r * r + .3 && q > (r - 1.2) * (r - 1.2)) api.px(cx + x, cy + y, col); } },
    glyphs(str, x, y, table, col, gap = 1) { let cx = x; for (const ch of str) { const g = table[ch]; if (!g) { cx += 2; continue; } api.sprite(g, cx, y, { "#": col }); cx += g[0].length + gap; } return cx - x - gap; },
    glyphW(str, table, gap = 1) { let w = 0; for (const ch of str) { const g = table[ch]; w += (g ? g[0].length : 2) + gap; } return w - gap; },
    rgba() { return new Uint8Array(ctx.getImageData(0, 0, W, H).data); },
  };
  return api;
}

// ======================================================================================================
// From here to the next ===== line: the prototype's drawing code (v1, "01 Gantry, iteration 2"), unchanged.
// ======================================================================================================

// Heavy display digits, 6×11, 2 px stems (Rule 3 pixel-art face)
const HEAVY={
"0":[".####.","######","##..##","##..##","##..##","##..##","##..##","##..##","##..##","######",".####."],
"1":["..##..",".###..","####..","..##..","..##..","..##..","..##..","..##..","..##..","######","######"],
"2":[".####.","######","##..##","....##","...###","..###.",".###..","###...","##....","######","######"],
"3":[".####.","######","##..##","....##","..###.","..####","....##","....##","##..##","######",".####."],
"4":["...##.","..###.",".####.","###.#.","##..#.","##..##","######","######","....##","....##","....##"],
"5":["######","######","##....","##....","#####.","######","....##","....##","##..##","######",".####."],
"6":[".####.","######","##..##","##....","#####.","######","##..##","##..##","##..##","######",".####."],
"7":["######","######","....##","...###","...##.","..###.","..##..","..##..",".##...",".##...",".##..."],
"8":[".####.","######","##..##","##..##",".####.",".####.","##..##","##..##","##..##","######",".####."],
"9":[".####.","######","##..##","##..##","##..##","######",".#####","....##","##..##","######",".####."],
".":["..","..","..","..","..","..","..","..","..","##","##"],
"-":["....","....","....","....","....","####","####","....","....","....","...."],
};
// Small 3×5 caps/digits for receding captions
const MINI={
"0":["###","#.#","#.#","#.#","###"],"1":[".#.","##.",".#.",".#.","###"],"2":["###","..#","###","#..","###"],
"3":["###","..#",".##","..#","###"],"4":["#.#","#.#","###","..#","..#"],"5":["###","#..","###","..#","###"],
"6":["###","#..","###","#.#","###"],"7":["###","..#",".#.",".#.",".#."],"8":["###","#.#","###","#.#","###"],
"9":["###","#.#","###","..#","###"],".":[".",".",".",".","#"],"-":["...","...","###","...","..."],"+":["...",".#.","###",".#.","..."],
"m":[".....","####.","#.#.#","#.#.#","#.#.#"],"s":[".##","#..",".#.","..#","##."],
"B":["##.","#.#","##.","#.#","##."],"E":["###","#..","##.","#..","###"],"S":[".##","#..",".#.","..#","##."],"T":["###",".#.",".#.",".#.",".#."],
"P":["##.","#.#","##.","#..","#.."],"G":[".##","#..","#.#","#.#",".##"],"O":[".#.","#.#","#.#","#.#",".#."],"A":[".#.","#.#","###","#.#","#.#"],"R":["##.","#.#","##.","#.#","#.#"],
};
const RED="#FF1E1E", DIMRED="#3A0606", WHITE="#FFFFFF", GREY="#888888", GREEN="#3DDC84", YELLOW="#FFC400", DECO="#1A1A1A";

const X=i=>4+i*14;
// Slanted pixel-art face (Rule 3: fixed words are pixel art). Drawn upright, then sheared 1 px per 2 rows (2:1 steps).
function shear(rows){ const H=rows.length, k=Math.floor((H-1)/2); return rows.map((r,y)=>".".repeat(Math.floor((H-1-y)/2))+r+".".repeat(k-Math.floor((H-1-y)/2))); }
// START: 10×8, 2 px strokes
const S8={
 S:[".#########","##########","##........","##########","##########","........##","##########","#########."],
 T:["##########","##########","....##....","....##....","....##....","....##....","....##....","....##...."],
 A:["..######..",".########.","##......##","##########","##########","##......##","##......##","##......##"],
 R:["#########.","##########","##......##","##########","#########.","##....##..","##.....##.","##......##"],
};
// JUMP: 14×14 (M 15), 3 px strokes
const rep=(r,n)=>Array(n).fill(r);
const S14={
 J:[...rep(".........###",9),...rep("###......###",3),"############",".##########."],
 U:[...rep("###......###",12),"############",".##########."],
 M:[".#############.","###############",...rep("###...###...###",12)],
 P:["###########.","############",...rep("###......###",5),"############","###########.",...rep("###.........",5)],
};
function word(str,set,gap){ // compose upright letters, then shear the whole word
  const H=set[str[0]].length; const rows=Array(H).fill("");
  [...str].forEach((ch,i)=>{ for(let y=0;y<H;y++) rows[y]+=(i?".".repeat(gap):"")+set[ch][y]; });
  return shear(rows);
}
const START=word("START",S8,2), JUMP=word("JUMP",S14,3);
const cx=(g)=>Math.round((72-g[0].length)/2);

// ---- helpers for smooth motion ----
const clamp=(v,a=0,b=1)=>Math.max(a,Math.min(b,v));
const easeOut=u=>1-Math.pow(1-u,3), easeInOut=u=>u<.5?4*u*u*u:1-Math.pow(-2*u+2,3)/2;
function mix(hex,k,base="#000000"){ const p=h=>[1,3,5].map(i=>parseInt(h.slice(i,i+2),16)); const A=p(hex),B=p(base);
  return "#"+A.map((v,i)=>Math.round(B[i]+(v-B[i])*clamp(k)).toString(16).padStart(2,"0")).join(""); }
// fractional fill: edge pixels get partial brightness, so motion moves smoothly between LEDs
const frect=(s,x,y,w,h,col)=>{ s.ctx.fillStyle=col; s.ctx.fillRect(x,y,w,h); };

// ---- Waiting: wide signal under the top Start button, waves ripple out continuously ----
const TRI=[[34,37],[32,39],[30,41]];          // rows 1..3
const EMIT=800, TRAVEL=2400, REACH=28;         // a new wave every 800 ms, each eases out to the edge in 2400 ms
const BREATH=2400, TRAIL=520, TRAIL_STEPS=12;  // triangle breathes once per 2.4 s; each wave drags a 520 ms fading trace
function waveAt(s,age,k){ if(age<0||age>TRAVEL) return; const u=age/TRAVEL, d=1+easeOut(u)*REACH, col=mix(GREEN,k*(1-u)*(1-u));
  TRI.forEach(([a,b],i)=>{ frect(s,a-d-2,1+i,2,1,col); frect(s,b+1+d,1+i,2,1,col); }); }
function signal(s,t,waves=true){
  const glow=0.6+0.4*(0.5+0.5*Math.cos((t%BREATH)/BREATH*2*Math.PI));   // slow breathing, 60–100%
  TRI.forEach(([a,b],i)=>s.rect(a,1+i,b-a+1,1,mix(GREEN,glow)));
  if(!waves) return;
  for(let k=0;k<Math.ceil((TRAVEL+TRAIL)/EMIT)+1;k++){
    const age=(t%EMIT)+k*EMIT;
    for(let j=TRAIL_STEPS;j>=1;j--) waveAt(s,age-j*(TRAIL/TRAIL_STEPS),0.45*Math.pow(1-j/(TRAIL_STEPS+1),2)); // trace, oldest first
    waveAt(s,age,1);                                                                                          // the wave head
  }
}
function wait(s,t,fade=1){ signal(s,t); s.sprite(START,cx(START),7,{"#":mix(WHITE,fade)}); }

// ---- Lights: each lamp warms up over 90 ms; all snap off together at lights out ----
const lights=(s,n,warm=1)=>{ for(let i=0;i<5;i++){ if(i<n-1||(i===n-1&&warm>=1)) s.disc(X(i),4,8,RED);
  else if(i===n-1){ s.ring(X(i),4,8,DECO); s.disc(X(i),4,8,mix(RED,easeOut(warm))); } else s.ring(X(i),4,8,DECO);} };
const out=(s)=>{ for(let i=0;i<5;i++) s.ring(X(i),4,8,DECO); };
function result(s,ms,best,k=1){ const str=(ms/1000).toFixed(3); const w=s.glyphW(str,HEAVY)+2+3; const x=Math.round((72-w)/2);
  s.glyphs(str,x,3,HEAVY,mix(best?GREEN:WHITE,k)); s.glyphs("s",x+w-3,9,MINI,mix(GREY,k)); }

// ---- Jump: yellow sweeps in from both edges to the centre (leading edge leans with the italic), then JUMP appears ----
const JX=cx(JUMP);
const JT={sweep:380, hold:120, reveal:520, rest:900};   // whole alert 1920 ms
function sweep(s,u){ const p=easeInOut(clamp(u))*52;            // 0 → 52 px from each edge; at 0 nothing is lit
  for(let y=0;y<16;y++){ const lean=(15-y)/2; const wl=p-7.5+lean; if(wl>0) frect(s,0,y,wl,1,YELLOW); const xr=72-p+lean; if(xr<72) frect(s,xr,y,72-xr,1,YELLOW); } }
function jumpAt(s,tt){ // tt = ms since the early press
  let T=tt;
  if(T<JT.sweep){ lights(s,3); sweep(s,T/JT.sweep); return; } T-=JT.sweep;
  if(T<JT.hold){ s.rect(0,0,72,16,YELLOW); return; } T-=JT.hold;
  if(T<JT.reveal){ const k=easeOut(T/JT.reveal); s.rect(0,0,72,16,mix(YELLOW,1-k)); s.sprite(JUMP,JX,1,{"#":YELLOW}); return; } T-=JT.reveal;
  s.sprite(JUMP,JX,1,{"#":YELLOW});
}
const JTOTAL=Object.values(JT).reduce((a,b)=>a+b,0);

// ---- Get ready: a chequered flag waves across from the right edge to the left, wiping START away to the empty gantry ----
const FLAG={w:80,cell:4,lean:0.2,wave:0.45,len:16,speed:700};   // 80 px wide: at mid-travel it covers all 72 columns
const FT={wipe:1100, empty:1000};    // flag wipe 1.1 s, then 1 s of empty gantry before the first light
function flagEdge(y,pos,t){ return pos+FLAG.lean*(y-8)+FLAG.wave*Math.sin(2*Math.PI*(y/FLAG.len)-t/FLAG.speed*2*Math.PI); }
function wipe(s,t,before,after){ // t: ms into the wipe; before/after draw the screens on either side of the flag
  const u=clamp(t/FT.wipe), pos=72+8-easeInOut(u)*(72+FLAG.w+16);    // enters at the right edge, leaves by the left; centred at mid-travel
  const A=surface(), B=surface(); before(A); after(B);
  const da=A.ctx.getImageData(0,0,72,16).data, db=B.ctx.getImageData(0,0,72,16).data;
  const img=s.ctx.getImageData(0,0,72,16), d=img.data, N=3;
  for(let y=0;y<16;y++) for(let x=0;x<72;x++){
    let wsum=0,dsum=0,behind=0,ahead=0,shade=0;
    for(let j=0;j<N;j++) for(let i=0;i<N;i++){
      const X=x+(i+.5)/N, Y=y+(j+.5)/N, left=flagEdge(Y,pos,t), uu=X-left;
      if(uu<0){ ahead++; continue; } if(uu>FLAG.w){ behind++; continue; }
      const ang=2*Math.PI*(uu/20)-t/FLAG.speed*2*Math.PI, sh=0.88+0.12*Math.cos(ang);
      const vv=Y-8+FLAG.wave*0.4*Math.sin(ang);
      if((Math.floor(uu/FLAG.cell)+Math.floor((vv+100)/FLAG.cell))%2===0){ wsum++; shade+=sh; } else dsum++;
    }
    const tot=N*N, k=(y*72+x)*4, wv=wsum?shade/wsum:0, cw=wsum/tot, cd=dsum/tot, cb=behind/tot, ca=ahead/tot;
    for(let c=0;c<3;c++) d[k+c]=Math.round(db[k+c]*cb+da[k+c]*ca+255*wv*Math.pow(cw,1.6)+0x22*cd);
    d[k+3]=255;
  }
  s.ctx.putImageData(img,0,0);
}
function ready(s,t,tw=t){ // t = ms since Start was pressed; tw = clock for the waiting screen underneath
  if(t<FT.wipe) return wipe(s,t,(A)=>wait(A,tw),out);
  out(s);
}

// ======================================================================================================
// End of the prototype's code. Below: the same drawings split into layers the firmware can stack.
// ======================================================================================================

/**
 * The flag wipe as an overlay. The prototype mixes three things per pixel: the waiting screen ahead of the flag
 * (share `ca`), the flag, and the empty gantry behind it. On the bar the waiting animation keeps playing in its
 * own element underneath, so this layer draws only the flag and the gantry, with alpha = 1 - ca. Blended over the
 * live waiting screen it gives the prototype's pixel: flag + gantry + waiting·ca.
 */
function wipeOverlay(s,t){
  const u=clamp(t/FT.wipe), pos=72+8-easeInOut(u)*(72+FLAG.w+16);
  const B=surface(); out(B); const db=B.ctx.getImageData(0,0,72,16).data;
  const img={data:new Uint8ClampedArray(72*16*4)}, d=img.data, N=3;
  for(let y=0;y<16;y++) for(let x=0;x<72;x++){
    let wsum=0,dsum=0,behind=0,ahead=0,shade=0;
    for(let j=0;j<N;j++) for(let i=0;i<N;i++){
      const X=x+(i+.5)/N, Y=y+(j+.5)/N, left=flagEdge(Y,pos,t), uu=X-left;
      if(uu<0){ ahead++; continue; } if(uu>FLAG.w){ behind++; continue; }
      const ang=2*Math.PI*(uu/20)-t/FLAG.speed*2*Math.PI, sh=0.88+0.12*Math.cos(ang);
      const vv=Y-8+FLAG.wave*0.4*Math.sin(ang);
      if((Math.floor(uu/FLAG.cell)+Math.floor((vv+100)/FLAG.cell))%2===0){ wsum++; shade+=sh; } else dsum++;
    }
    const tot=N*N, k=(y*72+x)*4, wv=wsum?shade/wsum:0, cw=wsum/tot, cd=dsum/tot, cb=behind/tot, ca=ahead/tot;
    const alpha=1-ca;
    if(alpha<=0) continue;                         // fully ahead of the flag: see-through
    for(let c=0;c<3;c++){ const premul=db[k+c]*cb+255*wv*Math.pow(cw,1.6)+0x22*cd; d[k+c]=Math.round(premul/alpha); }
    d[k+3]=Math.round(alpha*255);
  }
  s.ctx.putImageData(img,0,0);
}

/**
 * The jump alert as an overlay over the lights. During the sweep only the yellow is drawn (the lights element
 * underneath shows the lamps that were lit at the press); from the hold on, the layer is opaque, as in jumpAt().
 */
function jumpOverlay(s,tt){
  if(tt<JT.sweep){ sweep(s,tt/JT.sweep); return; }
  s.rect(0,0,72,16,"#000000");
  jumpAt(s,tt);
}

/** Fully opaque start sequence after the wipe: empty gantry 1 s, then 5 lights at 1 s, each warming up in 90 ms. */
function gantryAt(s,T){ // T = ms since Start, T >= FT.wipe
  if(T<FT.wipe+FT.empty) return out(s);
  const e=T-FT.wipe-FT.empty, n=Math.min(5,1+Math.floor(e/1000));
  lights(s,n,(e%1000)/90);
}

// ------------------------------------------------------------------------------------------ the timeline

/** Sample times for `ms` of motion at the real frame pace; inclusiveEnd adds the final state as the last frame. */
const times = (ms, inclusiveEnd = false) => {
  const list = [];
  for (let i = 0; i * PLAY_MS < ms; i++) list.push(i * PLAY_MS);
  if (inclusiveEnd) list.push(ms);
  return list;
};
/** A seamless loop: a whole number of frames spread evenly over the period. */
const loopTimes = (period) => {
  const n = Math.round(period / PLAY_MS);
  return Array.from({ length: n }, (_, i) => (i * period) / n);
};

function buildMain() {
  const frames = [];
  const sections = [];
  const add = (name, list) => {
    const start = frames.length;
    frames.push(...list);
    sections.push({ name, start, end: frames.length - 1 });
  };

  // Waiting: a seamless 2.4 s loop (waves every 800 ms, the triangle breathes once per 2400 ms).
  add("waiting", loopTimes(BREATH).map((t) => { const s = surface(); wait(s, t); return s.rgba(); }));

  // Start pressed: flag wipe (overlay) → 1 s empty gantry → lights 1…5, ending on five lit lamps (it holds there).
  const LAST_LAMP = FT.wipe + FT.empty + 4000 + 90;
  add("start", times(LAST_LAMP, true).map((T) => {
    if (T < FT.wipe) { const s = surface(true); wipeOverlay(s, T); return s.rgba(); }
    const s = surface(); gantryAt(s, T); return s.rgba();
  }));

  // Static gantries: n lamps lit (lit0 is lights out). Shown at lights out and frozen under the jump alert.
  for (let n = 0; n <= 5; n++) add(`lit${n}`, [(() => { const s = surface(); lights(s, n); return s.rgba(); })()]);

  // Jump start: 1920 ms, yellow sweeps in over the lamps, then JUMP comes out of the yellow.
  add("jump", times(JTOTAL).map((t) => { const s = surface(true); jumpOverlay(s, t); return s.rgba(); }));

  return { width: 72, height: 16, fps: FPS, colorMode: "argb8888", frames, sections };
}

/**
 * The result's glyphs, one 6×11 cell per character, drawn see-through around the strokes so neighbours can sit
 * close. Sections per character c: `w<c>` fades in white over 160 ms, `g<c>` fades in green and stays green until
 * 2 s (new personal best), `h<c>` is white and still (after the 2 s). The unit `s` (3×5, grey) has `unit`.
 */
function buildGlyphs() {
  const W = 6, H = 11, FADE = 160, BEST = 2000;
  const frames = [];
  const sections = [];
  const glyph = (rows, col) => { const s = surface(true, W, H); s.sprite(rows, 0, 0, { "#": col }); return s.rgba(); };
  const add = (name, list) => { const start = frames.length; frames.push(...list); sections.push({ name, start, end: frames.length - 1 }); };
  const name = (c) => (c === "." ? "dot" : c);
  for (const c of "0123456789.") {
    add(`w${name(c)}`, times(FADE, true).map((t) => glyph(HEAVY[c], mix(WHITE, t / FADE))));
    add(`g${name(c)}`, times(BEST).map((t) => glyph(HEAVY[c], mix(GREEN, t / FADE))));
    add(`h${name(c)}`, [glyph(HEAVY[c], WHITE)]);
  }
  add("unit", times(FADE, true).map((t) => glyph(MINI.s, mix(GREY, t / FADE))));
  return { width: W, height: H, fps: FPS, colorMode: "argb8888", frames, sections };
}

// ------------------------------------------------------------------------------------ previews (PNG)

function png(w, h, rgba) {
  const rows = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) { rows[y * (w * 4 + 1)] = 0; Buffer.from(rgba.buffer, rgba.byteOffset + y * w * 4, w * 4).copy(rows, y * (w * 4 + 1) + 1); }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

/** Frames of one section side by side at 10× as LED dots (unlit dots #0C0C0C), every `step`-th frame. */
function contactSheet(anim, frames, step) {
  const pick = frames.filter((_, i) => i % step === 0 || i === frames.length - 1);
  const S = 10, GAP = 12, fw = anim.width * S, fh = anim.height * S;
  const W = pick.length * (fw + GAP), H = fh;
  const out = new Uint8Array(W * H * 4);
  pick.forEach((f, n) => {
    for (let y = 0; y < anim.height; y++) for (let x = 0; x < anim.width; x++) {
      const o = (y * anim.width + x) * 4, a = f[o + 3] / 255;
      const lit = [f[o] * a, f[o + 1] * a, f[o + 2] * a];
      const col = lit.some((v) => v > 0) ? lit : [12, 12, 12];
      for (let dy = 1; dy < 9; dy++) for (let dx = 1; dx < 9; dx++) {
        const corner = (dx === 1 || dx === 8) && (dy === 1 || dy === 8);
        if (corner) continue;
        const q = ((y * S + dy) * W + n * (fw + GAP) + x * S + dx) * 4;
        out[q] = col[0]; out[q + 1] = col[1]; out[q + 2] = col[2]; out[q + 3] = 255;
      }
    }
  });
  return png(W, H, out);
}

// ----------------------------------------------------------------------------------------------- main

const preview = process.argv.includes("--preview");
const animDir = path.join(ROOT, "src/animations");
fs.mkdirSync(animDir, { recursive: true });
for (const [file, anim] of [["lights.anim", buildMain()], ["glyphs.anim", buildGlyphs()]]) {
  const bytes = encodeAnim(anim);
  // Round trip: what the bar will decode must be exactly what was drawn.
  const back = decodeAnim(bytes);
  anim.frames.forEach((f, i) => {
    const g = back.frames[i];
    for (let p = 0; p < f.length; p += 4) {
      const same = anim.colorMode === "argb8888" ? f[p] === g[p] && f[p + 1] === g[p + 1] && f[p + 2] === g[p + 2] && f[p + 3] === g[p + 3]
        : f[p] === g[p] && f[p + 1] === g[p + 1] && f[p + 2] === g[p + 2];
      if (!same) throw new Error(`${file}: frame ${i} does not round-trip at pixel ${p / 4}`);
    }
  });
  fs.writeFileSync(path.join(animDir, file), bytes);
  console.log(`${file}: ${anim.frames.length} frames, ${anim.sections.length} sections, ${bytes.length} bytes`);
  if (preview) {
    const dir = path.join(ROOT, "previews");
    fs.mkdirSync(dir, { recursive: true });
    for (const s of anim.sections) {
      if (file === "glyphs.anim" && !["w0", "g0", "wdot", "unit"].includes(s.name)) continue;
      const frames = anim.frames.slice(s.start, s.end + 1);
      const step = Math.max(1, Math.ceil(frames.length / 12));
      fs.writeFileSync(path.join(dir, `${path.basename(file, ".anim")}-${s.name}.png`), contactSheet(anim, frames, step));
    }
  }
}
