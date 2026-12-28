// Particle-effect engine for the discipline-room stories (op51-55). Plays the exported Unity ParticleSystem prefabs
// in assets/cg/effects (<id>.json + tex/*.webp) over the scene. Ported from Dumper's reference render of ef62015
// (62015-effect-spec.md): billboards AND mesh layers, HDR colour (CustomDataModule.color0, unclamped), shape scale,
// radial/orbital velocity, draw order (sortingOrder, then higher sortingFudge first), rotation, cubic-Hermite curves,
// {min,max} start colours, op51 space-0 screen canvas, and the screen-distortion grab-pass (node order last).
(function (global) {
'use strict';

const FX = {};

// ---- curves & gradients (formats from update_effects.py) ----
// A scalar curve is a number, {min,max}, {scale,keys}, or {scale,keys,keysMin}. keys are [time, value, inSlope, outSlope].
// AnimationCurves interpolate with cubic Hermite (the key tangents); colour/alpha gradients interpolate LINEARLY.
function keyAt(keys, t) {
  if (!keys || !keys.length) return 0;
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1], b = keys[i];
    if (t <= b[0]) {
      const d = b[0] - a[0]; if (d <= 0) return a[1];
      const ot = a[3], it = b[2];
      if (typeof ot !== 'number' || !isFinite(ot) || typeof it !== 'number' || !isFinite(it)) return a[1];   // stepped key ("inf" slope): hold the left value
      const s = (t - a[0]) / d, s2 = s * s, s3 = s2 * s;
      return (2 * s3 - 3 * s2 + 1) * a[1] + (s3 - 2 * s2 + s) * d * ot + (3 * s2 - 2 * s3) * b[1] + (s3 - s2) * d * it;
    }
  }
  return keys[keys.length - 1][1];
}
function curve(c, t, rnd) {
  if (c == null) return 0;
  if (typeof c === 'number') return c;
  if (c.keys) {
    const sc = c.scale == null ? 1 : c.scale;
    const v = keyAt(c.keys, t) * sc;
    if (c.keysMin) { const lo = keyAt(c.keysMin, t) * sc, r = rnd == null ? Math.random() : rnd; return lo + (v - lo) * r; }
    return v;
  }
  if (c.min != null) { const r = rnd == null ? Math.random() : rnd; return c.min + (c.max - c.min) * r; }
  return 0;
}
function lerpKeys(keys, t, n) {   // keys: [[time, c0..cn-1]], linear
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
// {min,max} is LERPED by one random per particle (Unity does not pick a side). Used too for CustomDataModule.color0.
function gradient(g, t, rnd) {
  if (!g) return [1, 1, 1, 1];
  if (Array.isArray(g)) return g.slice();
  if (g.min != null) {
    const lo = gradient(g.min, t, rnd), hi = gradient(g.max, t, rnd), r = rnd == null ? Math.random() : rnd;
    return [lo[0] + (hi[0] - lo[0]) * r, lo[1] + (hi[1] - lo[1]) * r, lo[2] + (hi[2] - lo[2]) * r, lo[3] + (hi[3] - lo[3]) * r];
  }
  const rgb = lerpKeys(g.color, t, 3), a = lerpKeys(g.alpha, t, 1);
  return [rgb[0], rgb[1], rgb[2], a[0]];
}
// A random spawn offset within the emitter's shape (x,y only), scaled by ShapeModule.m_Scale. Sphere/hemisphere/cone/
// cone-volume/circle (0/2/4/8/10) spawn on a disc (radiusThickness carves an inner ring, arc limits the sweep); a box (5)
// spawns uniformly in -.5..5 of the scale; everything else (e.g. cone-from-a-point type 6) spawns at the origin.
function shapePoint(sh) {
  if (!sh || !sh.enabled) return [0, 0];
  const sc = sh.m_Scale || [1, 1, 1], type = sh.type;
  if (type === 5) return [(Math.random() - 0.5) * sc[0], (Math.random() - 0.5) * sc[1]];
  if (type === 0 || type === 2 || type === 4 || type === 8 || type === 10) {
    const rv = sh.radius, R = (rv && rv.value != null ? rv.value : rv) || 0;
    if (!R) return [0, 0];
    const rt = sh.radiusThickness != null ? sh.radiusThickness : 1, inner = Math.max(0, 1 - rt);
    const q = R * Math.sqrt(inner * inner + (1 - inner * inner) * Math.random());
    const av = sh.arc, arc = (av && av.value != null ? av.value : (typeof av === 'number' ? av : 360)) || 360;
    const ang = Math.random() * arc * Math.PI / 180;
    return [q * Math.cos(ang) * sc[0], q * Math.sin(ang) * sc[1]];
  }
  return [0, 0];
}

// ---- GL program for particles (separate colour + alpha textures, tint possibly >1 for HDR, premultiplied out) ----
const VS = 'attribute vec2 a_pos; attribute vec2 a_uv; attribute vec4 a_col; uniform mat3 u_proj;' +
  'varying vec2 v_uv; varying vec4 v_col; void main(){ vec3 p = u_proj * vec3(a_pos,1.0); gl_Position = vec4(p.xy,0.0,1.0); v_uv=a_uv; v_col=a_col; }';
const FS = 'precision mediump float; varying vec2 v_uv; varying vec4 v_col;' +
  'uniform sampler2D u_color; uniform sampler2D u_alpha; uniform float u_hasAlpha;' +
  'void main(){ vec4 c = texture2D(u_color, v_uv); float a = u_hasAlpha > 0.5 ? texture2D(u_alpha, v_uv).r : c.a;' +
  ' float alpha = a * v_col.a; gl_FragColor = vec4(c.rgb * v_col.rgb * alpha, alpha); }';   // premultiplied; v_col.rgb may exceed 1 (HDR)

// ---- screen-distortion grab-pass program (node 1): warps the finished canvas (scene + the effect's own layers) ----
const DVS = 'attribute vec2 a_pos; void main(){ gl_Position = vec4(a_pos,0.0,1.0); }';
const DFS = 'precision highp float; uniform sampler2D u_grab; uniform sampler2D u_mask;' +
  'uniform vec2 u_wh; uniform vec2 u_center; uniform float u_half; uniform float u_z; uniform float u_alpha;' +
  'void main(){ vec2 F = gl_FragCoord.xy;' +
  ' float u = (F.x - u_center.x) / (2.0*u_half) + 0.5; float v = (F.y - u_center.y) / (2.0*u_half) + 0.5;' +
  ' float inside = (u>=0.0 && u<=1.0 && v>=0.0 && v<=1.0) ? 1.0 : 0.0;' +
  ' float mask = texture2D(u_mask, vec2(u,v)).r * inside;' +
  ' float disp = (u_z - 1.0) * mask;' +                                   // z: 2 -> 1 over 0.5s; zoom-out about the screen centre
  ' vec2 s = vec2(F.x + (F.x - u_wh.x*0.5)*disp, F.y + (F.y - u_wh.y*0.5)*disp);' +
  ' vec4 g = texture2D(u_grab, s / u_wh); float al = u_alpha * mask;' +   // gate by the soft mask circle, not the quad box: the reference is RGB-only so its box-wide composite is a no-op, but our canvas has alpha and a box-wide composite leaves a visible rectangle
  ' gl_FragColor = vec4(g.rgb*al, g.a*al); }';   // premultiplied lerp by (g.a*al): transparent grab leaves the canvas untouched (DOM backdrop can't warp)

let prog = null, loc = null, vbuf = null, ibuf = null, verts = null, idx = null, nv = 0, ni = 0;
const maxV = 16384, STRIDE = 8;   // x y u v r g b a
let dprog = null, dloc = null, fsbuf = null, grabTex = null;   // distortion pass
// All of tkfx's GL objects belong to one GL context; useGl() rebuilds everything when the player replaces/restores it.
let curGl = null;
function resetGL(gl) {
  prog = null; loc = null; vbuf = null; ibuf = null; verts = null; idx = null; nv = 0; ni = 0;
  dprog = null; dloc = null; fsbuf = null; grabTex = null;
  curColor = null; curAlpha = null; curAdd = -1;
  whiteTex = null;
  for (const [name, e] of texCache) { e.tex = gl.createTexture(); e.loaded = false; fillTex(gl, e, name); }
}
function useGl(gl) {
  if (gl === curGl) return;
  curGl = gl; resetGL(gl);
  const cv = gl.canvas;
  if (cv && !cv._tkfxHooked) { cv._tkfxHooked = true; cv.addEventListener('webglcontextrestored', () => { if (gl === curGl) resetGL(gl); }); }
}
function compile(gl, ty, src) { const s = gl.createShader(ty); gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s)); return s; }
function initGL(gl) {
  useGl(gl);
  if (prog) return;
  prog = gl.createProgram();
  gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VS)); gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FS));
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
  loc = { pos: gl.getAttribLocation(prog, 'a_pos'), uv: gl.getAttribLocation(prog, 'a_uv'), col: gl.getAttribLocation(prog, 'a_col'),
    proj: gl.getUniformLocation(prog, 'u_proj'), color: gl.getUniformLocation(prog, 'u_color'),
    alpha: gl.getUniformLocation(prog, 'u_alpha'), hasAlpha: gl.getUniformLocation(prog, 'u_hasAlpha') };
  vbuf = gl.createBuffer(); ibuf = gl.createBuffer();
  verts = new Float32Array(maxV * STRIDE); idx = new Uint16Array(maxV * 3);
}
function initDistort(gl) {
  if (dprog) return;
  dprog = gl.createProgram();
  gl.attachShader(dprog, compile(gl, gl.VERTEX_SHADER, DVS)); gl.attachShader(dprog, compile(gl, gl.FRAGMENT_SHADER, DFS));
  gl.linkProgram(dprog);
  if (!gl.getProgramParameter(dprog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(dprog));
  dloc = { pos: gl.getAttribLocation(dprog, 'a_pos'), grab: gl.getUniformLocation(dprog, 'u_grab'), mask: gl.getUniformLocation(dprog, 'u_mask'),
    wh: gl.getUniformLocation(dprog, 'u_wh'), center: gl.getUniformLocation(dprog, 'u_center'), half: gl.getUniformLocation(dprog, 'u_half'),
    z: gl.getUniformLocation(dprog, 'u_z'), alpha: gl.getUniformLocation(dprog, 'u_alpha') };
  fsbuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, fsbuf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, 1, 1, -1, 1]), gl.STATIC_DRAW);
  grabTex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, grabTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
}

let whiteTex = null;
function white(gl) { if (whiteTex) return whiteTex; whiteTex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, whiteTex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR); return whiteTex; }

const texCache = new Map();   // name -> {tex, loaded, base}
function fillTex(gl, e, name) {
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    if (gl !== curGl) return;
    gl.bindTexture(gl.TEXTURE_2D, e.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    e.loaded = true;
  };
  img.src = e.base + 'tex/' + encodeURIComponent(name) + '.webp';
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
// Colour / alpha texture a material samples, its blend mode, and whether it is an HDR-colour or screen-distortion shader.
function materialInfo(gl, mat, base) {
  const tx = mat.textures || {}, shader = mat.shader || '';
  const colorName = (tx._MainTex || tx._Texture || tx._BaseRGB || {}).tex;
  const alphaName = (tx._AlphaTex || tx._AlphaTexture || {}).tex;
  return { color: loadTex(gl, colorName, base), alpha: loadTex(gl, alphaName, base),
    additive: /Additive/i.test(shader), hdr: /HDR/i.test(shader), distortion: /Distortion/i.test(shader) };
}

// ---- Effect template: parse the prefab once, resolve textures/meshes, sort the layers ----
const templates = new Map();
function templateFor(id, base) {
  if (templates.has(id)) return templates.get(id);
  const p = fetch(base + id + '.json').then(r => r.ok ? r.json() : null).then(d => {
    if (!d) return null;
    const t = { id, data: d, emitters: [], distortion: null, ready: false, gl: null, base };
    templates.set(id, t);
    return t;
  }).catch(() => null);
  templates.set(id, p);
  return p;
}
function prepare(gl, t) {
  useGl(gl);
  if (t.ready) return;
  const d = t.data, nodes = d.nodes;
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
    if (!ps || !r || r.m_Enabled === false) continue;
    const matName = (r.m_Materials || [])[0], mat = matName && d.materials[matName];
    if (!mat) continue;
    const info = materialInfo(gl, mat, t.base);
    if (info.distortion) {   // screen-distortion grab-pass; ScreenDistortion2 is a different shader we don't implement yet
      if (ps.EmissionModule && !/ScreenDistortion2/i.test(mat.shader || '')) {
        const im = ps.InitialModule || {};
        t.distortion = { ps, mask: info.color, off: worldOff(i), life: Math.max(0.001, curve(im.startLifetime, 0)),
          delay: curve(ps.startDelay, 0), startSize: curve(im.startSize, 0) };
      }
      continue;
    }
    if (!ps.EmissionModule) continue;
    const mode = r.m_RenderMode == null ? 0 : r.m_RenderMode;
    let mesh = null;
    if (mode === 4) { mesh = (d.meshes || {})[r.m_Mesh]; if (!mesh) continue; }
    else if (mode !== 0 && mode !== 1) continue;   // only billboards and meshes
    const V = ps.VelocityModule;
    const radial = !!(V && V.enabled && V.radial != null && V.radial !== 0);
    t.emitters.push({ node: i, ps, off: worldOff(i), mat: info, mesh, mode, align: r.m_RenderAlignment || 0, radial,
      order: r.m_SortingOrder || 0, fudge: r.m_SortingFudge || 0, length: ps.lengthInSec || 1, looping: !!ps.looping });
  }
  // back to front: sorting order ascending, then HIGHER sorting fudge first, then node index
  t.emitters.sort((a, b) => a.order - b.order || b.fudge - a.fudge || a.node - b.node);
  t.ready = true; t.gl = gl;
}

// ---- A live instance, transformed by op51 (position + space), op52 (scale %) and op53 (rotation) ----
class Instance {
  constructor(t) { this.t = t; this.on = true; this.age = 0;
    this.space = 1; this.ox = 0; this.oy = 0; this.oz = 0; this.sx = 100; this.sy = 100; this.rot = 0; this.h = 1000; this.loop = false; this.once = false;
    this.emitters = t.emitters.map(e => { const d = curve(e.ps.startDelay, 0);
      return { e, t: d > 0 ? -d : 0, acc: 0, cyc: 0, bursts: new Array((e.ps.EmissionModule.m_Bursts || []).length).fill(0), parts: [] }; }); }
  setT(o) { for (const k of ['space', 'ox', 'oy', 'oz', 'sx', 'sy', 'rot', 'h', 'loop', 'once']) if (o[k] != null) this[k] = o[k]; return this; }
  stop() { this.on = false; }
  loopingEm(em) { return !this.once && (em.e.looping || this.loop); }
  dead() {
    for (const em of this.emitters) { if (em.parts.length) return false; if (this.on && (this.loopingEm(em) || em.t < em.e.length)) return false; }
    const dd = this.t.distortion;
    if (dd && this.on && this.age < dd.delay + dd.life) return false;
    return true;
  }
  update(dt) {
    if (dt > 0.1) dt = 0.1;
    this.age += dt;
    for (const em of this.emitters) {
      const ps = em.e.ps, emit = ps.EmissionModule, life = em.e.length, looping = this.loopingEm(em);
      em.t += dt;
      if (this.on && em.t >= 0 && (em.t <= life || looping)) {
        if (looping) { const cyc = Math.floor(em.t / life); if (cyc !== em.cyc) { em.cyc = cyc; for (let b = 0; b < em.bursts.length; b++) em.bursts[b] = 0; } }
        const phase = looping ? em.t % life : em.t;
        em.acc += curve(emit.rateOverTime, (phase % life) / life) * dt;
        while (em.acc >= 1) { em.acc -= 1; this.spawn(em); }
        const bursts = emit.m_Bursts || [];
        for (let b = 0; b < bursts.length; b++) {
          if (em.bursts[b] === 0 && phase >= bursts[b].time) { em.bursts[b] = 1;
            const count = curve(bursts[b].countCurve, 0); for (let k = 0; k < count; k++) this.spawn(em); }
        }
      }
      const vel = ps.VelocityModule;
      for (let i = em.parts.length - 1; i >= 0; i--) {
        const p = em.parts[i]; p.age += dt;
        if (p.age >= p.life) { em.parts.splice(i, 1); continue; }
        if (!em.e.radial) {   // linear velocity drift (startSpeed direction + VelocityModule x/y); radial layers integrate in draw instead
          const lt = p.age / p.life;
          if (vel && vel.enabled) { p.vx = curve(vel.x, lt, p.rv); p.vy = curve(vel.y, lt, p.rz); }
          p.px += p.vx * dt; p.py += p.vy * dt;
        }
      }
    }
  }
  spawn(em) {
    const ps = em.e.ps, init = ps.InitialModule;
    if (em.parts.length >= (init.maxNumParticles || 1000)) return;
    const rl = Math.random(), rsz = Math.random(), rrot = Math.random(), rcol = Math.random();
    const [px0, py0] = shapePoint(ps.ShapeModule);
    const dir = Math.random() * Math.PI * 2, spd = curve(init.startSpeed, 0, Math.random());
    em.parts.push({ px0, py0, px: px0, py: py0, vx: Math.cos(dir) * spd, vy: Math.sin(dir) * spd, age: 0,
      life: Math.max(0.001, curve(init.startLifetime, 0, rl)),
      size: curve(init.startSize, 0, rsz),
      sizeY: init.size3D && init.startSizeY != null ? curve(init.startSizeY, 0, rsz) : null,   // non-uniform size only in 3D-size mode
      sizeZ: init.size3D && init.startSizeZ != null ? curve(init.startSizeZ, 0, rsz) : null,
      rot: curve(init.startRotation, 0, rrot) || 0,
      col: gradient(init.startColor, 0, rcol),   // {min,max} evaluated now
      r: Math.random(), rc: Math.random(), rf: Math.random(), rv: Math.random(), rz: Math.random() });
  }
  // Position at the current age. Radial layers (62015): spawn offset carried out by radial speed + orbitalZ rotation
  // (reference: 20 substeps). Other layers: the linearly-integrated position from update().
  posAt(ps, p, lt, age) {
    const V = ps.VelocityModule;
    if (!(V && V.enabled && V.radial != null && V.radial !== 0)) return [p.px, p.py];
    let px = p.px0, py = p.py0;
    const N = 20;
    for (let k = 0; k < N; k++) {
      const l = lt * k / N, dt = age / N, d = Math.hypot(px, py) || 1e-6, rad = curve(V.radial, l, p.rv);
      px += px / d * rad * dt; py += py / d * rad * dt;
      const ang = curve(V.orbitalZ, l, p.rz) * dt, c = Math.cos(ang), s = Math.sin(ang), nx = px * c - py * s, ny = px * s + py * c;
      px = nx; py = ny;
    }
    return [px, py];
  }
  // op52/op51 transform for this instance's space; returns the anchor, unit scale, y sign and projection.
  frame(gl, sceneProj) {
    const er = -this.rot / 100 * Math.PI / 180;
    if (this.space === 0) {   // op51 space 0 = the 1242x2688 UI canvas, orthographic, FIXED on screen (screen proj)
      const W = gl.drawingBufferWidth, H = gl.drawingBufferHeight, Kc = H / 2688, u = Kc * (this.sx / 100);
      return { proj: screenProj(W, H), ax: W / 2 + (this.ox / 100) * Kc, ay: H / 2 - (this.oy / 100) * Kc, kx: u, ky: u, ys: -1, pas: -1, er };
    }
    // space 1: a FIXED point in the scene world (pans/zooms/rolls with the picture via the world->clip proj)
    const h = this.h;
    let ax = this.ox * h / 51960, ay = this.oy * h / 51960, ux = (h / 519.6) * (this.sx / 100), uy = (h / 519.6) * (this.sy / 100);
    if (this.oz && curFit) {   // op51 z != 0: sits in front of the scene plane, perspective-magnify about the frame centre
      const camZ = (curFit.height / h - 0.23) * 45000, D = camZ / 100 + 100, denom = D + this.oz / 100;
      if (denom > 0) { const m = D / denom, cx = curFit.x + curFit.width / 2, cy = curFit.y + curFit.height / 2;
        ax = cx + (ax - cx) * m; ay = cy + (ay - cy) * m; ux *= m; uy *= m; }
    }
    return { proj: sceneProj, ax, ay, kx: ux, ky: uy, ys: 1, pas: 1, er };
  }
  draw(gl, f) {
    const cer = Math.cos(f.er), ser = Math.sin(f.er);
    for (const em of this.emitters) {
      const ps = em.e.ps, size = ps.SizeModule, color = ps.ColorModule, custom = ps.CustomDataModule, rotM = ps.RotationModule;
      const mat = em.e.mat, uvm = ps.UVModule && ps.UVModule.enabled ? ps.UVModule : null;
      const mesh = em.e.mesh, aligned = !!mesh && em.e.align === 4;
      const sep = size && size.enabled && size.separateAxes;
      for (const p of em.parts) {
        const lt = p.age / p.life;
        const sc = size && size.enabled ? curve(size.curve, lt, p.r) : 1;
        const szx = p.size * sc;                                                      // size over life; non-uniform only in size3D / separateAxes
        const szy = (p.sizeY == null ? p.size : p.sizeY) * (sep && size.y ? curve(size.y, lt, p.r) : sc);
        const szz = (p.sizeZ == null ? p.size : p.sizeZ) * (sep && size.z ? curve(size.z, lt, p.r) : sc);
        // colour: min(startColour,1) * ColorModule, then (HDR only) * CustomDataModule.color0, unclamped
        let r = Math.min(p.col[0], 1), g = Math.min(p.col[1], 1), b = Math.min(p.col[2], 1), a = Math.min(p.col[3], 1);
        if (color && color.enabled) { const cg = gradient(color.gradient, lt, p.rc); r *= cg[0]; g *= cg[1]; b *= cg[2]; a *= cg[3]; }
        if (mat.hdr && custom && custom.enabled && custom.color0) { const c1 = gradient(custom.color0, lt, p.rc); r *= c1[0]; g *= c1[1]; b *= c1[2]; }
        if (a <= 0) continue;
        const [lxp, lyp] = this.posAt(ps, p, lt, p.age);
        const lx = em.e.off.x + lxp, ly = em.e.off.y + lyp;
        const rx = lx * cer - ly * ser, ry = lx * ser + ly * cer;         // op53 effect rotation about the anchor
        const cx = f.ax + rx * f.kx, cy = f.ay + f.ys * ry * f.ky;
        const pa = p.rot + (rotM && rotM.enabled ? curve(rotM.curve, 0, p.rf) * p.age : 0);
        const ang = f.er + f.pas * pa;
        // tiled frame-sheet cell (UVModule); whole texture otherwise
        let tu0 = 0, tus = 1, tv0 = 0, tvs = 1;
        if (uvm) {
          const nx = uvm.tilesX, ny = uvm.tilesY, nf = nx * ny;
          const raw = (curve(uvm.startFrame, 0) || 0) + curve(uvm.frameOverTime, lt, p.rf) * nf;
          let fr = Math.floor(((raw % nf) + nf) % nf); if (fr >= nf) fr = nf - 1;
          const col = fr % nx, row = (fr / nx) | 0;
          tu0 = col / nx; tus = 1 / nx; tv0 = 1 - (row + 1) / ny; tvs = 1 / ny;
        }
        if (mesh) {
          // velocity-aligned basis (feathers, m_RenderAlignment 4): forward = velocity dir, right = cross(up0, fwd), up = cross(fwd, right)
          let rtx = 1, rty = 0, upx = 0, upy = 1, fwx = 0, fwy = 0;
          if (aligned) {
            const d = Math.hypot(lxp, lyp) || 1, rad = curve(ps.VelocityModule.radial, lt, p.rv), zz = curve(ps.VelocityModule.z, lt, p.rz);
            let fx = lxp / d * rad, fy = lyp / d * rad, fz = zz; const fn = Math.hypot(fx, fy, fz) || 1; fx /= fn; fy /= fn; fz /= fn;
            let rx = fz, rz = -fx; const rn = Math.hypot(rx, rz) || 1; rx /= rn; rz /= rn;           // right = normalize(cross([0,1,0], f)) = normalize([fz,0,-fx])
            const upX = fy * rz, upY = fz * rx - fx * rz;                                            // up = cross(f, right); we only need x,y
            rtx = rx; rty = 0; upx = upX; upy = upY; fwx = fx; fwy = fy;
          }
          const ca = Math.cos(ang), sa = Math.sin(ang), P = mesh.pos, UV = mesh.uv, IDX = mesh.index, nverts = P.length;
          mverts.length = 0;
          for (let vi = 0; vi < nverts; vi++) {
            const X = P[vi][0] * szx, Y = P[vi][1] * szy, Z = P[vi][2] * szz;
            let Xr = X * ca - Y * sa, Yr = X * sa + Y * ca;   // z-rotation (Zr = Z)
            if (aligned) { const nx = Xr * rtx + Yr * upx + Z * fwx, ny = Xr * rty + Yr * upy + Z * fwy; Xr = nx; Yr = ny; }
            const vx = cx + Xr * f.kx, vy = cy + f.ys * Yr * f.ky;
            const uu = tu0 + Math.min(Math.max(UV[vi][0], 0), 1) * tus, vv = tv0 + Math.min(Math.max(UV[vi][1], 0), 1) * tvs;
            mverts.push(vx, vy, uu, vv);
          }
          pushMesh(gl, mat, mverts, IDX, r, g, b, a);
        } else {
          const hw = szx * f.kx * 0.5, hh = szy * f.ky * 0.5, cU = Math.cos(ang), sU = Math.sin(ang);
          // corners for uv (0,0),(1,0),(1,1),(0,1): local (-hw,-hh)..(hw,hh) rotated by ang
          const X00 = cx + (-hw) * cU - (-hh) * sU, Y00 = cy + f.ys * ((-hw) * sU + (-hh) * cU);
          const X10 = cx + (hw) * cU - (-hh) * sU, Y10 = cy + f.ys * ((hw) * sU + (-hh) * cU);
          const X11 = cx + (hw) * cU - (hh) * sU, Y11 = cy + f.ys * ((hw) * sU + (hh) * cU);
          const X01 = cx + (-hw) * cU - (hh) * sU, Y01 = cy + f.ys * ((-hw) * sU + (hh) * cU);
          pushQuad(gl, mat, X00, Y00, X10, Y10, X11, Y11, X01, Y01, r, g, b, a, tu0, tv0, tu0 + tus, tv0 + tvs);
        }
      }
    }
  }
  // Screen-distortion grab-pass (node 1): grab the canvas, zoom it out about the screen centre in a soft circle, twice.
  distort(gl, W, H) {
    const dd = this.t.distortion; if (!dd) return;
    const l = (this.age - dd.delay) / dd.life; if (l < 0 || l >= 1) return;
    const mask = dd.mask; if (!mask || !mask.loaded) return;
    const dp = dd.ps, Kc = H / 2688, K = Kc * (this.sx / 100);
    const AX = W / 2 + (this.ox / 100) * Kc, AY = H / 2 - (this.oy / 100) * Kc;
    const cx = AX + dd.off.x * K, cyBu = H - (AY - dd.off.y * K);   // node's own pos (62015: [0,-78,0] -> 78 px below the anchor)
    const half = dd.startSize * (dp.SizeModule ? curve(dp.SizeModule.curve, l) : 1) * K / 2;
    const z = 1 - (dp.CustomDataModule ? curve(dp.CustomDataModule.vector0_0, l) : 0);
    const alpha = dp.ColorModule ? gradient(dp.ColorModule.gradient, l)[3] : 0;
    if (half <= 0 || alpha <= 0) return;
    initDistort(gl);
    gl.bindTexture(gl.TEXTURE_2D, grabTex);
    gl.copyTexImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 0, 0, W, H, 0);
    gl.useProgram(dprog);
    gl.bindBuffer(gl.ARRAY_BUFFER, fsbuf);
    gl.enableVertexAttribArray(dloc.pos); gl.vertexAttribPointer(dloc.pos, 2, gl.FLOAT, false, 0, 0);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, grabTex); gl.uniform1i(dloc.grab, 0);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, mask.tex); gl.uniform1i(dloc.mask, 1);
    gl.uniform2f(dloc.wh, W, H); gl.uniform2f(dloc.center, cx, cyBu); gl.uniform1f(dloc.half, half);
    gl.uniform1f(dloc.z, z); gl.uniform1f(dloc.alpha, alpha);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
    gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);
    gl.drawArrays(gl.TRIANGLE_FAN, 0, 4);   // burst of 2, both from the same grab
    gl.disableVertexAttribArray(dloc.pos);
  }
}
const mverts = [];   // scratch for mesh vertices

// ---- batching: group consecutive geometry by texture+blend, flush on change ----
let curColor = null, curAlpha = null, curAdd = -1;
function bindBatch(gl, mat, needV, needI) {
  const colorTex = mat.color && mat.color.loaded ? mat.color.tex : white(gl);
  const alphaTex = mat.alpha && mat.alpha.loaded ? mat.alpha.tex : null;
  const add = mat.additive ? 1 : 0;
  if (colorTex !== curColor || (alphaTex || null) !== curAlpha || add !== curAdd || nv + needV > maxV || ni + needI > idx.length) {
    flush(gl);
    curColor = colorTex; curAlpha = alphaTex; curAdd = add;
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, colorTex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, alphaTex || white(gl));
    gl.uniform1f(loc.hasAlpha, alphaTex ? 1 : 0);
    gl.blendFunc(gl.ONE, add ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
  }
}
function pushQuad(gl, mat, x0, y0, x1, y1, x2, y2, x3, y3, r, g, b, a, u0, v0, u1, v1) {
  bindBatch(gl, mat, 4, 6);
  const base = nv, v = verts;
  const push = (x, y, u, vv) => { const j = nv * STRIDE; v[j] = x; v[j + 1] = y; v[j + 2] = u; v[j + 3] = vv; v[j + 4] = r; v[j + 5] = g; v[j + 6] = b; v[j + 7] = a; nv++; };
  push(x0, y0, u0, v0); push(x1, y1, u1, v0); push(x2, y2, u1, v1); push(x3, y3, u0, v1);
  idx[ni++] = base; idx[ni++] = base + 1; idx[ni++] = base + 2; idx[ni++] = base; idx[ni++] = base + 2; idx[ni++] = base + 3;
}
function pushMesh(gl, mat, mv, index, r, g, b, a) {
  const nverts = mv.length / 4;
  bindBatch(gl, mat, nverts, index.length);
  const base = nv, v = verts;
  for (let i = 0; i < nverts; i++) { const j = nv * STRIDE, k = i * 4; v[j] = mv[k]; v[j + 1] = mv[k + 1]; v[j + 2] = mv[k + 2]; v[j + 3] = mv[k + 3]; v[j + 4] = r; v[j + 5] = g; v[j + 6] = b; v[j + 7] = a; nv++; }
  for (let i = 0; i < index.length; i++) idx[ni++] = base + index[i];
}
function flush(gl) {
  if (!ni) return;
  gl.bufferData(gl.ARRAY_BUFFER, verts.subarray(0, nv * STRIDE), gl.DYNAMIC_DRAW);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx.subarray(0, ni), gl.DYNAMIC_DRAW);
  gl.drawElements(gl.TRIANGLES, ni, gl.UNSIGNED_SHORT, 0);
  nv = 0; ni = 0;
}

function screenProj(W, H) { return new Float32Array([2 / W, 0, 0, 0, -2 / H, 0, -1, 1, 1]); }   // px (top-left, y-down) -> clip

// ---- public API ----
const live = [];
let curFit = null;
function setupMain(gl) {
  gl.useProgram(prog);
  gl.uniform1i(loc.color, 0); gl.uniform1i(loc.alpha, 1);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbuf); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibuf);
  const st = STRIDE * 4;
  gl.enableVertexAttribArray(loc.pos); gl.vertexAttribPointer(loc.pos, 2, gl.FLOAT, false, st, 0);
  gl.enableVertexAttribArray(loc.uv); gl.vertexAttribPointer(loc.uv, 2, gl.FLOAT, false, st, 8);
  gl.enableVertexAttribArray(loc.col); gl.vertexAttribPointer(loc.col, 4, gl.FLOAT, false, st, 16);
  gl.enable(gl.BLEND); gl.depthMask(false);
  curColor = curAlpha = null; curAdd = -1;
}
FX.spawn = function (t) { const inst = new Instance(t); live.push(inst); return inst; };
FX.load = function (id, base) { return Promise.resolve(templateFor(id, base)); };
FX.render = function (gl, proj, dt, fitBox) {
  curFit = fitBox || null;
  if (!live.length) return;
  initGL(gl);
  for (let i = live.length - 1; i >= 0; i--) { live[i].update(dt || 0); if (live[i].dead()) live.splice(i, 1); }
  if (!live.length) return;
  const W = gl.drawingBufferWidth, H = gl.drawingBufferHeight;
  setupMain(gl);
  for (const inst of live) {
    const f = inst.frame(gl, proj);
    flush(gl);
    gl.uniformMatrix3fv(loc.proj, false, f.proj);
    curColor = curAlpha = null; curAdd = -1;
    inst.draw(gl, f);
    flush(gl);
    if (inst.t.distortion) { inst.distort(gl, W, H); setupMain(gl); }   // distortion uses its own program; rebind after
  }
  flush(gl);
  gl.disableVertexAttribArray(loc.pos); gl.disableVertexAttribArray(loc.uv); gl.disableVertexAttribArray(loc.col);
};
FX.prepare = prepare;
FX.clear = function () { live.length = 0; };
FX.count = function () { return live.reduce((n, i) => n + i.emitters.reduce((m, e) => m + e.parts.length, 0), 0); };

global.TKFX = FX;
})(typeof window !== 'undefined' ? window : globalThis);
