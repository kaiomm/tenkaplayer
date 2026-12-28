// Particle-effect engine for the discipline-room stories (op51-55). Plays the exported Unity ParticleSystem prefabs
// in assets/cg/effects (<id>.json + tex/*.webp) over the scene, in the same world space tkspine draws in.
// A first pass: billboard particles only (initial / emission+bursts / shape / colour / size / velocity over lifetime).
// Mesh- and stretched-render modes, sub-emitters, UV sheet animation and rotation are TODO. Tuned by eye via FX_SCALE.
(function (global) {
'use strict';

const FX = {};
const FX_SCALE = 0.12;   // effect-local units -> world units (the prefabs work in ~thousands; tuned against the game)

// ---- curves & gradients (formats from update_effects.py) ----
// A curve is a number, {min,max}, {scale,keys}, or {scale,keys,keysMin}. keys are [time, value, inSlope, outSlope].
// Linear interpolation for now (tangents ignored); close enough for a first pass.
function keyAt(keys, t) {
  if (!keys || !keys.length) return 0;
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1], b = keys[i];
    if (t <= b[0]) { const d = b[0] - a[0]; return d > 0 ? a[1] + (b[1] - a[1]) * ((t - a[0]) / d) : a[1]; }
  }
  return keys[keys.length - 1][1];
}
function curve(c, t, rnd) {
  if (c == null) return 0;
  if (typeof c === 'number') return c;
  if (c.keys) {
    const v = keyAt(c.keys, t) * (c.scale == null ? 1 : c.scale);
    if (c.keysMin) { const lo = keyAt(c.keysMin, t) * (c.scale == null ? 1 : c.scale); return lo + (v - lo) * (rnd == null ? Math.random() : rnd); }
    return v;
  }
  if (c.min != null) return c.min + (c.max - c.min) * (rnd == null ? Math.random() : rnd);
  return 0;
}
// A random spawn offset within the emitter's shape. Circle/disc (type 10/11) and sphere-ish shapes are all
// treated as a 2D disc of `radius` (radiusThickness carves out an inner ring; arc limits the sweep). No shape -> origin.
function shapePoint(sh) {
  if (!sh || !sh.enabled) return [0, 0];
  const rv = sh.radius, R = (rv && rv.value != null ? rv.value : rv) || 0;
  if (!R) return [0, 0];
  const rt = sh.radiusThickness != null ? sh.radiusThickness : 1, inner = Math.max(0, 1 - rt);
  const r = R * Math.sqrt(inner * inner + (1 - inner * inner) * Math.random());   // uniform over the disc area
  const av = sh.arc, arc = (av && av.value != null ? av.value : (typeof av === 'number' ? av : 360)) || 360;
  const ang = Math.random() * arc * Math.PI / 180;
  return [r * Math.cos(ang), r * Math.sin(ang)];
}
function lerpKeys(keys, t, n) {   // keys: [[time, c0..cn-1]], returns the n interpolated channels
  const out = new Array(n);
  if (!keys || !keys.length) { for (let i = 0; i < n; i++) out[i] = 1; return out; }
  if (t <= keys[0][0]) { for (let i = 0; i < n; i++) out[i] = keys[0][i + 1]; return out; }
  for (let k = 1; k < keys.length; k++) {
    const a = keys[k - 1], b = keys[k];
    if (t <= b[0]) { const d = b[0] - a[0], u = d > 0 ? (t - a[0]) / d : 0; for (let i = 0; i < n; i++) out[i] = a[i + 1] + (b[i + 1] - a[i + 1]) * u; return out; }
  }
  const last = keys[keys.length - 1]; for (let i = 0; i < n; i++) out[i] = last[i + 1]; return out;
}
// A gradient is {color:[[t,r,g,b]], alpha:[[t,a]]}, a flat [r,g,b,a], or {min,max} of either. Returns [r,g,b,a].
function gradient(g, t, rnd) {
  if (!g) return [1, 1, 1, 1];
  if (Array.isArray(g)) return g.slice();
  if (g.min != null) return gradient(rnd < 0.5 ? g.min : g.max, t, rnd);   // random between two (pick once per particle)
  const rgb = lerpKeys(g.color, t, 3), a = lerpKeys(g.alpha, t, 1);
  return [rgb[0], rgb[1], rgb[2], a[0]];
}

// ---- GL program for particles (separate colour + alpha textures, tint, premultiplied out for additive/alpha blend) ----
const VS = 'attribute vec2 a_pos; attribute vec2 a_uv; attribute vec4 a_col; uniform mat3 u_proj;' +
  'varying vec2 v_uv; varying vec4 v_col; void main(){ vec3 p = u_proj * vec3(a_pos,1.0); gl_Position = vec4(p.xy,0.0,1.0); v_uv=a_uv; v_col=a_col; }';
const FS = 'precision mediump float; varying vec2 v_uv; varying vec4 v_col;' +
  'uniform sampler2D u_color; uniform sampler2D u_alpha; uniform float u_hasAlpha;' +
  'void main(){ vec4 c = texture2D(u_color, v_uv); float a = u_hasAlpha > 0.5 ? texture2D(u_alpha, v_uv).r : c.a;' +
  ' float alpha = a * v_col.a; gl_FragColor = vec4(c.rgb * v_col.rgb * alpha, alpha); }';   // premultiplied

let prog = null, loc = null, vbuf = null, ibuf = null, verts = null, idx = null, nv = 0, ni = 0, maxV = 8192;
const STRIDE = 8;   // x y u v r g b a
// All of tkfx's GL objects (program, buffers, textures) belong to one GL context. The player can replace that
// context - a new character makes a new canvas, and a lost context is restored (sometimes on the same canvas) -
// after which the old objects are invalid and reusing them gives INVALID_OPERATION and garbled effects. useGl()
// notices the change and rebuilds everything against the live context.
let curGl = null;
function resetGL(gl) {
  prog = null; loc = null; vbuf = null; ibuf = null; verts = null; idx = null; nv = 0; ni = 0;
  curColor = null; curAlpha = null; curAdd = -1;
  whiteTex = null;                                  // remade on demand by white()
  for (const [name, e] of texCache) { e.tex = gl.createTexture(); e.loaded = false; fillTex(gl, e, name); }   // keep each entry object (templates hold refs); give it a fresh texture in this context
}
function useGl(gl) {
  if (gl === curGl) return;
  curGl = gl;
  resetGL(gl);
  const cv = gl.canvas;
  if (cv && !cv._tkfxHooked) {   // a context restored on the same canvas keeps the same gl object, so identity can't catch it: rebuild on the event
    cv._tkfxHooked = true;
    cv.addEventListener('webglcontextrestored', () => { if (gl === curGl) resetGL(gl); });
  }
}
function initGL(gl) {
  useGl(gl);
  if (prog) return;
  const sh = (ty, src) => { const s = gl.createShader(ty); gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; };
  prog = gl.createProgram();
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  loc = { pos: gl.getAttribLocation(prog, 'a_pos'), uv: gl.getAttribLocation(prog, 'a_uv'), col: gl.getAttribLocation(prog, 'a_col'),
    proj: gl.getUniformLocation(prog, 'u_proj'), color: gl.getUniformLocation(prog, 'u_color'),
    alpha: gl.getUniformLocation(prog, 'u_alpha'), hasAlpha: gl.getUniformLocation(prog, 'u_hasAlpha') };
  vbuf = gl.createBuffer(); ibuf = gl.createBuffer();
  verts = new Float32Array(maxV * STRIDE); idx = new Uint16Array(maxV * 6 / 4);
}

// A 1x1 fallback texture (white) so a draw never binds null.
let whiteTex = null;
function white(gl) { if (whiteTex) return whiteTex; whiteTex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, whiteTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR); return whiteTex; }

const texCache = new Map();   // name -> {tex, loaded, base}; the textures live in the current GL context (rebuilt by resetGL)
function fillTex(gl, e, name) {   // (re)load the image into e.tex for the current context
  const img = new Image();
  img.crossOrigin = 'anonymous';   // the textures come from the asset server (another origin) on the live site; WebGL needs a CORS request
  img.onload = () => {
    if (gl !== curGl) return;   // the context was replaced while this loaded; resetGL has issued a fresh load, so drop this one
    gl.bindTexture(gl.TEXTURE_2D, e.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);   // restore the default: this is a shared GL context, and tkspine's texture uploads must not inherit the flip (it scrambles the next scene/model)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    e.loaded = true;
  };
  img.src = e.base + 'tex/' + encodeURIComponent(name) + '.webp';   // some names have a space (e.g. "Blade_Line Glow_rgb") - encode for the R2 key
}
function loadTex(gl, name, base) {
  if (!name) return null;
  let e = texCache.get(name);
  if (e) return e;
  e = { tex: gl.createTexture(), loaded: false, base };
  texCache.set(name, e);
  fillTex(gl, e, name);
  return e;
}

// Which colour / alpha texture a material samples, and its blend mode.
function materialInfo(gl, mat, base) {
  const tx = mat.textures || {};
  const colorName = (tx._MainTex || tx._Texture || tx._BaseRGB || {}).tex;
  const alphaName = (tx._AlphaTex || tx._AlphaTexture || {}).tex;
  const shader = mat.shader || '';
  const additive = /Additive/i.test(shader);
  return { color: loadTex(gl, colorName, base), alpha: loadTex(gl, alphaName, base), additive };
}

// ---- Effect template: parse the prefab once, resolve textures, precompute each node's effect-space offset ----
const templates = new Map();   // id -> template (or a pending promise)
function templateFor(id, base) {
  if (templates.has(id)) return templates.get(id);
  const p = fetch(base + id + '.json').then(r => r.ok ? r.json() : null).then(d => {
    if (!d) return null;
    const t = { id, data: d, emitters: [], ready: false, gl: null, base };
    templates.set(id, t);
    return t;
  }).catch(() => null);
  templates.set(id, p);
  return p;
}
// Resolve GL resources for a template against this gl (once).
function prepare(gl, t) {
  useGl(gl);
  if (t.ready) return;
  const d = t.data, nodes = d.nodes;
  // effect-space offset of each node (walk parents; 2D position only, scaled; rotation ignored for now)
  const off = nodes.map(() => null);
  const worldOff = i => {
    if (off[i]) return off[i];
    const n = nodes[i], lp = n.pos || [0, 0, 0], ls = n.scale || [1, 1, 1];
    if (n.parent < 0) return (off[i] = { x: lp[0], y: lp[1], sx: ls[0], sy: ls[1] });
    const p = worldOff(n.parent);
    return (off[i] = { x: p.x + lp[0] * p.sx, y: p.y + lp[1] * p.sy, sx: p.sx * ls[0], sy: p.sy * ls[1] });
  };
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i], ps = n.ps, r = n.renderer;
    if (!ps || !ps.EmissionModule || !r || r.m_Enabled === false) continue;   // no emitter / nothing drawn
    const mode = r.m_RenderMode == null ? 0 : r.m_RenderMode;
    if (mode !== 0 && mode !== 1) continue;   // TODO meshes (4) and stretched specifics; billboards only for now
    const matName = (r.m_Materials || [])[0];
    const mat = matName && d.materials[matName];
    if (!mat) continue;
    if (/Distortion/i.test(mat.shader || '')) continue;   // the screen-distortion layer can be skipped (Dumper)
    t.emitters.push({ node: i, ps, off: worldOff(i), mat: materialInfo(gl, mat, t.base), length: ps.lengthInSec || 1, looping: !!ps.looping });
  }
  t.ready = true; t.gl = gl;
}

// ---- A live instance, transformed by op51 (position + space), op52 (scale %) and op53 (rotation) ----
// space 1 = the CG scene's world (anchor = op51.xy * h/51960, 1 particle unit = h/519.6 scene units; follows the
// camera because we draw in the scene's world->clip proj). space 0 = the 1242x2688 story canvas, 1 unit = 1px (TODO:
// needs a screen-space proj; approximated for now). h is the scene height. (All from Dumper's data analysis.)
class Instance {
  constructor(t) { this.t = t; this.on = true; this.age = 0;
    this.space = 1; this.ox = 0; this.oy = 0; this.oz = 0; this.sx = 100; this.sy = 100; this.rot = 0; this.h = 1000; this.loop = false; this.once = false;
    this.emitters = t.emitters.map(e => { const d = curve(e.ps.startDelay, 0);   // honour the layer's start delay (clock begins below zero; no emission until it reaches 0)
      return { e, t: d > 0 ? -d : 0, acc: 0, cyc: 0, bursts: new Array((e.ps.EmissionModule.m_Bursts || []).length).fill(0), parts: [] }; }); }
  setT(o) { for (const k of ['space', 'ox', 'oy', 'oz', 'sx', 'sy', 'rot', 'h', 'loop', 'once']) if (o[k] != null) this[k] = o[k]; return this; }
  stop() { this.on = false; }   // stop emitting; existing particles live out their lifetime
  loopingEm(em) { return !this.once && (em.e.looping || this.loop); }   // once = one play only, even if the prefab loops (op55 turns)
  // Dead = nothing left on screen and nothing more to emit (a one-shot/non-looping instance auto-dies after its burst; a looping one only once stopped).
  dead() {
    for (const em of this.emitters) {
      if (em.parts.length) return false;
      if (this.on && (this.loopingEm(em) || em.t < em.e.length)) return false;
    }
    return true;
  }
  update(dt) {
    if (dt > 0.1) dt = 0.1;
    this.age += dt;
    for (const em of this.emitters) {
      const ps = em.e.ps, emit = ps.EmissionModule, life = em.e.length;
      const looping = this.loopingEm(em);
      em.t += dt;
      if (this.on && em.t >= 0 && (em.t <= life || looping)) {   // em.t < 0 = still inside the start delay: no emission yet
        // looping emitter: re-arm its one-shot bursts at the start of each new cycle (else a burst-only word plays once)
        if (looping) { const cyc = Math.floor(em.t / life); if (cyc !== em.cyc) { em.cyc = cyc; for (let b = 0; b < em.bursts.length; b++) em.bursts[b] = 0; } }
        const phase = looping ? em.t % life : em.t;
        const rate = curve(emit.rateOverTime, (phase % life) / life);
        em.acc += rate * dt;
        while (em.acc >= 1) { em.acc -= 1; this.spawn(em); }
        const bursts = emit.m_Bursts || [];
        for (let b = 0; b < bursts.length; b++) {
          if (em.bursts[b] === 0 && phase >= bursts[b].time) { em.bursts[b] = 1;
            const count = curve(bursts[b].countCurve, 0); for (let k = 0; k < count; k++) this.spawn(em); }
        }
      }
      const vel = ps.VelocityModule;
      for (let i = em.parts.length - 1; i >= 0; i--) {
        const p = em.parts[i];
        p.age += dt;
        if (p.age >= p.life) { em.parts.splice(i, 1); continue; }
        const lt = p.age / p.life;
        if (vel && vel.enabled) { p.vx = p.bvx + curve(vel.x, lt, p.rx); p.vy = p.bvy + curve(vel.y, lt, p.ry); }
        p.px += p.vx * dt; p.py += p.vy * dt;
      }
    }
  }
  spawn(em) {
    const ps = em.e.ps, init = ps.InitialModule;
    if (em.parts.length >= (init.maxNumParticles || 1000)) return;
    const rx = Math.random(), ry = Math.random(), rc = Math.random();
    const dir = Math.random() * Math.PI * 2, spd = curve(init.startSpeed, 0);
    const [sx0, sy0] = shapePoint(ps.ShapeModule);   // random spawn offset within the emitter shape (disc) - words scatter in a radius-15 circle
    em.parts.push({
      px: sx0, py: sy0, vx: Math.cos(dir) * spd, vy: Math.sin(dir) * spd, bvx: 0, bvy: 0,
      age: 0, life: Math.max(0.01, curve(init.startLifetime, 0)),
      size: curve(init.startSize, 0),
      sizeY: (init.size3D && init.startSizeY != null) ? curve(init.startSizeY, 0) : null,   // startSizeY only applies in 3D-size mode; else the size is uniform (else the word stretches)
      rot: curve(init.startRotation, 0) || 0,   // random start rotation (radians); tilts the billboard, combined with op53 in draw
      col: init.startColor || [1, 1, 1, 1], rx, ry, rc,
    });
  }
  // Append this instance's particle quads to the batch (fx program already bound). TRS: scale, rotate, translate.
  draw(gl) {
    const h = this.h;
    let ax, ay, ux, uy;
    if (this.space === 0) { ax = this.ox / 100; ay = this.oy / 100; ux = this.sx / 100; uy = this.sy / 100; }
    // space 1: a FIXED point in the scene world (Dumper: it pans/zooms/rolls WITH the scene picture, which the world->clip proj already does - it is NOT attached to the camera).
    else {
      ax = this.ox * h / 51960; ay = this.oy * h / 51960; ux = (h / 519.6) * (this.sx / 100); uy = (h / 519.6) * (this.sy / 100);
      // op51 z != 0 (only 10029): the word sits in FRONT of the scene plane, so perspective-magnify it about the frame centre (Dumper).
      // camZ recovered from the current frame height (inverse of targetBox); D = camZ/100 + 100; m = D / (D + z/100).
      if (this.oz && curFit) {
        const camZ = (curFit.height / h - 0.23) * 45000, D = camZ / 100 + 100, denom = D + this.oz / 100;
        if (denom <= 0) return;   // in front of / behind the camera: don't draw
        const m = D / denom, cx = curFit.x + curFit.width / 2, cy = curFit.y + curFit.height / 2;
        ax = cx + (ax - cx) * m; ay = cy + (ay - cy) * m; ux *= m; uy *= m;
      }
    }
    const baseTh = -this.rot / 100 * Math.PI / 180, bcos = Math.cos(baseTh), bsin = Math.sin(baseTh);   // op53 effect rotation (hundredths of a degree)
    for (const em of this.emitters) {
      const ps = em.e.ps, size = ps.SizeModule, color = ps.ColorModule, mat = em.e.mat;
      const uvm = ps.UVModule && ps.UVModule.enabled ? ps.UVModule : null;   // tiled frame-sheet animation (e.g. the Circle ring sheet)
      for (const p of em.parts) {
        const lt = p.age / p.life;
        let w = p.size, hgt = p.sizeY == null ? p.size : p.sizeY;
        if (size && size.enabled) { const sc = curve(size.curve, lt, p.rc); w *= sc; hgt *= (size.separateAxes && size.y ? curve(size.y, lt, p.rc) : sc); }
        // particle centre: offset (disc + node) rotated by the EFFECT rotation, then translated to the anchor
        const lx = (em.e.off.x + p.px) * ux, ly = (em.e.off.y + p.py) * uy;
        const cx = ax + bcos * lx - bsin * ly, cy = ay + bsin * lx + bcos * ly;
        const hw = w * ux * 0.5, hh = hgt * uy * 0.5;
        let r = p.col[0], g = p.col[1], b = p.col[2], a = p.col[3];
        if (color && color.enabled) { const cg = gradient(color.gradient, lt, p.rc); r *= cg[0]; g *= cg[1]; b *= cg[2]; a *= cg[3]; }
        if (a <= 0) continue;
        // the billboard itself is tilted by the effect rotation PLUS this particle's random start rotation
        const th = baseTh + (p.rot || 0), cos = Math.cos(th), sin = Math.sin(th);
        const dxX = cos * hw, dxY = sin * hw, dyX = -sin * hh, dyY = cos * hh;
        let u0, v0, u1, v1;   // one frame of the tiled sheet (else undefined -> whole texture)
        if (uvm) {
          const nf = uvm.tilesX * uvm.tilesY;
          const raw = (curve(uvm.startFrame, 0) || 0) + curve(uvm.frameOverTime, lt, p.rc) * nf;
          let f = Math.floor(((raw % nf) + nf) % nf); if (f >= nf) f = nf - 1;
          const col = f % uvm.tilesX, row = (f / uvm.tilesX) | 0;   // row 0 = TOP of the sheet
          u0 = col / uvm.tilesX; u1 = (col + 1) / uvm.tilesX;
          v0 = 1 - (row + 1) / uvm.tilesY; v1 = 1 - row / uvm.tilesY;   // textures upload FLIP_Y, so flip the row range
        }
        batchQuad(gl, mat,
          cx - dxX - dyX, cy - dxY - dyY, cx + dxX - dyX, cy + dxY - dyY,
          cx + dxX + dyX, cy + dxY + dyY, cx - dxX + dyX, cy - dxY + dyY, r, g, b, a, u0, v0, u1, v1);
      }
    }
  }
}

// ---- batching: group consecutive quads by texture+blend, flush on change ----
let curColor = null, curAlpha = null, curAdd = -1;
function batchQuad(gl, mat, x0, y0, x1, y1, x2, y2, x3, y3, r, g, b, a, u0, v0, u1, v1) {
  if (u0 == null) { u0 = 0; v0 = 0; u1 = 1; v1 = 1; }   // default: the whole texture (no UV sheet)
  const colorTex = mat.color && mat.color.loaded ? mat.color.tex : white(gl);
  const alphaTex = mat.alpha && mat.alpha.loaded ? mat.alpha.tex : null;
  const add = mat.additive ? 1 : 0;
  if (colorTex !== curColor || (alphaTex || null) !== curAlpha || add !== curAdd || nv + 4 > maxV) {
    flush(gl);
    curColor = colorTex; curAlpha = alphaTex; curAdd = add;
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, colorTex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, alphaTex || white(gl));
    gl.uniform1f(loc.hasAlpha, alphaTex ? 1 : 0);
    gl.blendFunc(gl.ONE, add ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);   // premultiplied: additive or alpha-over
  }
  const base = nv, v = verts;
  const push = (x, y, u, vv) => { const j = nv * STRIDE; v[j] = x; v[j + 1] = y; v[j + 2] = u; v[j + 3] = vv; v[j + 4] = r; v[j + 5] = g; v[j + 6] = b; v[j + 7] = a; nv++; };
  push(x0, y0, u0, v0); push(x1, y1, u1, v0); push(x2, y2, u1, v1); push(x3, y3, u0, v1);
  idx[ni++] = base; idx[ni++] = base + 1; idx[ni++] = base + 2; idx[ni++] = base; idx[ni++] = base + 2; idx[ni++] = base + 3;
}
function flush(gl) {
  if (!ni) return;
  gl.bufferData(gl.ARRAY_BUFFER, verts.subarray(0, nv * STRIDE), gl.DYNAMIC_DRAW);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx.subarray(0, ni), gl.DYNAMIC_DRAW);
  gl.drawElements(gl.TRIANGLES, ni, gl.UNSIGNED_SHORT, 0);
  nv = 0; ni = 0;
}

// ---- public API ----
const live = [];   // active instances
let lastTick = 0;
let curFit = null;   // the scene's camera box {x,y,width,height} this frame, for the op51 z perspective magnification
FX.spawn = function (t) {   // t is a prepared template; set position/scale/rotation via inst.setT({space,ox,oy,sx,sy,rot,h,loop})
  const inst = new Instance(t); live.push(inst); return inst;
};
FX.load = function (id, base) { return Promise.resolve(templateFor(id, base)); };
// Called from the player's draw loop (afterFrame). dt from the player; proj is world->clip.
FX.render = function (gl, proj, dt, fitBox) {
  curFit = fitBox || null;
  if (!live.length) { return; }
  initGL(gl);
  for (let i = live.length - 1; i >= 0; i--) { live[i].update(dt || 0); if (live[i].dead()) live.splice(i, 1); }
  if (!live.length) return;
  gl.useProgram(prog);
  gl.uniformMatrix3fv(loc.proj, false, proj);
  gl.uniform1i(loc.color, 0); gl.uniform1i(loc.alpha, 1);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbuf); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibuf);
  const st = STRIDE * 4;
  gl.enableVertexAttribArray(loc.pos); gl.vertexAttribPointer(loc.pos, 2, gl.FLOAT, false, st, 0);
  gl.enableVertexAttribArray(loc.uv); gl.vertexAttribPointer(loc.uv, 2, gl.FLOAT, false, st, 8);
  gl.enableVertexAttribArray(loc.col); gl.vertexAttribPointer(loc.col, 4, gl.FLOAT, false, st, 16);
  gl.enable(gl.BLEND); gl.depthMask(false);
  curColor = curAlpha = null; curAdd = -1;
  for (const inst of live) inst.draw(gl);
  flush(gl);
  gl.disableVertexAttribArray(loc.pos); gl.disableVertexAttribArray(loc.uv); gl.disableVertexAttribArray(loc.col);
};
FX.prepare = prepare;
FX.clear = function () { live.length = 0; };   // drop all instances (e.g. leaving a room)
FX.count = function () { return live.reduce((n, i) => n + i.emitters.reduce((m, e) => m + e.parts.length, 0), 0); };

global.TKFX = FX;
})(typeof window !== 'undefined' ? window : globalThis);
