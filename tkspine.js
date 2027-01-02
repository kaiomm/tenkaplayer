/*
 * tkspine.js: a small Spine 3.8 runtime and WebGL player for the TKFM test page.
 *
 * Written for this project from the Spine 3.8 data formats and runtime behaviour; it does not use
 * Esoteric Software's runtime code. It reads .skel (binary) and .json skeletons with libGDX .atlas
 * files, poses bones with IK, transform and path constraints, plays and mixes animations on tracks,
 * and draws regions and meshes (weighted, linked, deformed, clipped, two-colour tinted) with WebGL.
 *
 * Everything lives under the global TK. The page uses: TK.Player, TK.Skeleton, TK.Animation,
 * TK.AttachmentTimeline, TK.MixBlend, TK.MixDirection, and the objects they hand out.
 */
(function (global) {
'use strict';

const TK = {};
// Degree/radian factors from pi rounded to single precision, as the editor's runtimes use: poses that sit
// right on +-180 degrees (mirrored bones) then wrap the same way.
const DEG = 3.1415927 / 180, RAD = 180 / 3.1415927;
const cosDeg = d => Math.cos(d * DEG), sinDeg = d => Math.sin(d * DEG);
// Angle wrapping as the editor's runtimes do it, so poses match at exactly +-180 degrees (axis-aligned
// bones hit that often, and with a partial mix the direction of the turn matters):
// degrees: to the nearest multiple of 360, halves rounding up; radians: one step into [-pi, pi].
const wrap180 = r => r - (16384 - ((16384.499999999996 - r / 360) | 0)) * 360;
const PI_F = 3.1415927;
const wrapPi = r => r > PI_F ? r - 2 * PI_F : r < -PI_F ? r + 2 * PI_F : r;
const clamp = (v, lo, hi) => v < lo ? lo : v > hi ? hi : v;

class Color {
  constructor(r = 1, g = 1, b = 1, a = 1) { this.r = r; this.g = g; this.b = b; this.a = a; }
  set(r, g, b, a) { this.r = r; this.g = g; this.b = b; this.a = a; return this; }
  copy(c) { this.r = c.r; this.g = c.g; this.b = c.b; this.a = c.a; return this; }
  clone() { return new Color(this.r, this.g, this.b, this.a); }
  static rgba8888(v) { return new Color(((v >>> 24) & 255) / 255, ((v >>> 16) & 255) / 255, ((v >>> 8) & 255) / 255, (v & 255) / 255); }
  static rgb888(v) { return new Color(((v >>> 16) & 255) / 255, ((v >>> 8) & 255) / 255, (v & 255) / 255, 1); }
  static hex(s) {   // rrggbb or rrggbbaa
    const n = i => parseInt(s.substr(i, 2), 16) / 255;
    return new Color(n(0), n(2), n(4), s.length >= 8 ? n(6) : 1);
  }
}
TK.Color = Color;

const MixBlend = TK.MixBlend = { setup: 0, first: 1, replace: 2, add: 3 };
const MixDirection = TK.MixDirection = { mixIn: 0, mixOut: 1 };
const TransformMode = TK.TransformMode = { normal: 0, onlyTranslation: 1, noRotationOrReflection: 2, noScale: 3, noScaleOrReflection: 4 };
const BlendMode = TK.BlendMode = { normal: 0, additive: 1, multiply: 2, screen: 3 };
const PositionMode = { fixed: 0, percent: 1 };
const SpacingMode = { length: 0, fixed: 1, percent: 2 };
const RotateMode = { tangent: 0, chain: 1, chainScale: 2 };

// ---------------------------------------------------------------- Atlas

class AtlasPage { constructor(name) { this.name = name; this.width = 0; this.height = 0; this.texture = null; } }
class AtlasRegion {
  constructor(page, name) {
    this.page = page; this.name = name;
    this.x = 0; this.y = 0; this.width = 0; this.height = 0;
    this.u = 0; this.v = 0; this.u2 = 0; this.v2 = 0;
    this.offsetX = 0; this.offsetY = 0; this.originalWidth = 0; this.originalHeight = 0;
    this.degrees = 0; this.index = -1;
  }
}

class Atlas {
  constructor(text) {
    this.pages = [];
    this.regions = [];
    let page = null, region = null;
    const nums = v => v.split(',').map(s => Number(s.trim()));
    for (const raw of text.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) { page = null; region = null; continue; }
      const colon = line.indexOf(':');
      if (!page) { page = new AtlasPage(line); this.pages.push(page); continue; }
      if (colon < 0) { region = new AtlasRegion(page, line); this.regions.push(region); continue; }
      const key = line.slice(0, colon).trim(), val = line.slice(colon + 1).trim();
      if (!region) {   // page properties
        if (key === 'size') [page.width, page.height] = nums(val);
        continue;
      }
      switch (key) {
        case 'rotate': region.degrees = val === 'true' ? 90 : val === 'false' ? 0 : Number(val); break;
        case 'xy': [region.x, region.y] = nums(val); break;
        case 'size': [region.width, region.height] = nums(val); break;
        case 'orig': [region.originalWidth, region.originalHeight] = nums(val); break;
        case 'offset': [region.offsetX, region.offsetY] = nums(val); break;
        case 'index': region.index = Number(val); break;
      }
    }
    for (const r of this.regions) {
      const p = r.page, rotated = r.degrees === 90 || r.degrees === 270;
      if (!r.originalWidth) { r.originalWidth = r.width; r.originalHeight = r.height; }
      r.u = r.x / p.width; r.v = r.y / p.height;
      // A rotated region is stored height x width in the page.
      r.u2 = (r.x + (rotated ? r.height : r.width)) / p.width;
      r.v2 = (r.y + (rotated ? r.width : r.height)) / p.height;
    }
    this.byName = new Map();
    for (const r of this.regions) if (!this.byName.has(r.name)) this.byName.set(r.name, r);
  }
  findRegion(name) { return this.byName.get(name) || null; }
}
TK.Atlas = Atlas;

// ---------------------------------------------------------------- Skeleton data

class BoneData {
  constructor(index, name, parent) {
    this.index = index; this.name = name; this.parent = parent;
    this.length = 0; this.x = 0; this.y = 0; this.rotation = 0;
    this.scaleX = 1; this.scaleY = 1; this.shearX = 0; this.shearY = 0;
    this.transformMode = TransformMode.normal; this.skinRequired = false;
  }
}
class SlotData {
  constructor(index, name, boneData) {
    this.index = index; this.name = name; this.boneData = boneData;
    this.color = new Color(); this.darkColor = null; this.attachmentName = null; this.blendMode = BlendMode.normal;
  }
}
class IkConstraintData {
  constructor(name) {
    this.name = name; this.order = 0; this.skinRequired = false; this.bones = []; this.target = null;
    this.mix = 1; this.softness = 0; this.bendDirection = 1; this.compress = false; this.stretch = false; this.uniform = false;
  }
}
class TransformConstraintData {
  constructor(name) {
    this.name = name; this.order = 0; this.skinRequired = false; this.bones = []; this.target = null;
    this.local = false; this.relative = false;
    this.offsetRotation = 0; this.offsetX = 0; this.offsetY = 0; this.offsetScaleX = 0; this.offsetScaleY = 0; this.offsetShearY = 0;
    this.rotateMix = 0; this.translateMix = 0; this.scaleMix = 0; this.shearMix = 0;
  }
}
class PathConstraintData {
  constructor(name) {
    this.name = name; this.order = 0; this.skinRequired = false; this.bones = []; this.target = null;
    this.positionMode = PositionMode.fixed; this.spacingMode = SpacingMode.length; this.rotateMode = RotateMode.tangent;
    this.offsetRotation = 0; this.position = 0; this.spacing = 0; this.rotateMix = 0; this.translateMix = 0;
  }
}
class EventData { constructor(name) { this.name = name; this.intValue = 0; this.floatValue = 0; this.stringValue = null; this.audioPath = null; this.volume = 1; this.balance = 0; } }

class Skin {
  constructor(name) { this.name = name; this.attachments = []; this.bones = []; this.constraints = []; }
  setAttachment(slotIndex, name, attachment) {
    const map = this.attachments[slotIndex] || (this.attachments[slotIndex] = {});
    map[name] = attachment;
  }
  getAttachment(slotIndex, name) {
    const map = this.attachments[slotIndex];
    return map && Object.prototype.hasOwnProperty.call(map, name) ? map[name] : null;
  }
  // Switching skins: slots showing an attachment of the old skin get the new skin's attachment of the same key.
  attachAll(skeleton, oldSkin) {
    oldSkin.attachments.forEach((map, slotIndex) => {
      if (!map) return;
      const slot = skeleton.slots[slotIndex];
      for (const key in map) {
        if (slot.attachment !== map[key]) continue;
        const a = this.getAttachment(slotIndex, key);
        if (a) slot.setAttachment(a);
      }
    });
  }
}
TK.Skin = Skin;

class SkeletonData {
  constructor() {
    this.name = null; this.version = null; this.hash = null;
    this.x = 0; this.y = 0; this.width = 0; this.height = 0;
    this.bones = []; this.slots = []; this.skins = []; this.defaultSkin = null;
    this.events = []; this.animations = [];
    this.ikConstraints = []; this.transformConstraints = []; this.pathConstraints = [];
  }
  findBone(n) { return this.bones.find(b => b.name === n) || null; }
  findSlot(n) { return this.slots.find(s => s.name === n) || null; }
  findSkin(n) { return this.skins.find(s => s.name === n) || null; }
  findAnimation(n) { return this.animations.find(a => a.name === n) || null; }
  findEvent(n) { return this.events.find(e => e.name === n) || null; }
}
TK.SkeletonData = SkeletonData;

// ---------------------------------------------------------------- Attachments

class Attachment { constructor(name) { this.name = name; } }

class RegionAttachment extends Attachment {
  constructor(name) {
    super(name);
    this.path = name; this.region = null; this.color = new Color();
    this.x = 0; this.y = 0; this.rotation = 0; this.scaleX = 1; this.scaleY = 1; this.width = 0; this.height = 0;
    this.offset = new Float32Array(8); this.uvs = new Float32Array(8);
  }
  // Corner offsets in bone space: BL, UL, UR, BR (x, y pairs), honouring stripped whitespace.
  updateOffset() {
    const r = this.region;
    const ow = r ? r.originalWidth : this.width, oh = r ? r.originalHeight : this.height;
    const rsx = this.width / ow * this.scaleX, rsy = this.height / oh * this.scaleY;
    const x1 = -this.width / 2 * this.scaleX + (r ? r.offsetX : 0) * rsx;
    const y1 = -this.height / 2 * this.scaleY + (r ? r.offsetY : 0) * rsy;
    const x2 = x1 + (r ? r.width : ow) * rsx, y2 = y1 + (r ? r.height : oh) * rsy;
    const c = cosDeg(this.rotation), s = sinDeg(this.rotation), o = this.offset;
    const pt = (i, x, y) => { o[i] = x * c - y * s + this.x; o[i + 1] = x * s + y * c + this.y; };
    pt(0, x1, y1); pt(2, x1, y2); pt(4, x2, y2); pt(6, x2, y1);
  }
  setRegion(region) {
    this.region = region;
    const u = this.uvs;
    if (region.degrees === 90) {   // the packed image is turned a quarter clockwise
      u[0] = region.u2; u[1] = region.v2; u[2] = region.u; u[3] = region.v2;
      u[4] = region.u; u[5] = region.v; u[6] = region.u2; u[7] = region.v;
    } else {
      u[0] = region.u; u[1] = region.v2; u[2] = region.u; u[3] = region.v;
      u[4] = region.u2; u[5] = region.v; u[6] = region.u2; u[7] = region.v2;
    }
  }
  computeWorldVertices(bone, out, offset, stride) {
    const o = this.offset, x = bone.worldX, y = bone.worldY, a = bone.a, b = bone.b, c = bone.c, d = bone.d;
    for (let i = 0; i < 8; i += 2, offset += stride) {
      out[offset] = o[i] * a + o[i + 1] * b + x;
      out[offset + 1] = o[i] * c + o[i + 1] * d + y;
    }
  }
}

let nextVertexAttachmentId = 0;
class VertexAttachment extends Attachment {
  constructor(name) {
    super(name);
    this.id = nextVertexAttachmentId++;
    this.bones = null;      // weighted: [count, boneIndex..., count, ...]
    this.vertices = null;   // unweighted: x, y pairs; weighted: x, y, weight per bone
    this.worldVerticesLength = 0;
    this.deformAttachment = this;
  }
  // World positions of vertices [start, start + count) (count in floats), into out with the given stride.
  computeWorldVertices(slot, start, count, out, offset, stride) {
    count = offset + (count >> 1) * stride;
    const deform = slot.deform, skelBones = slot.bone.skeleton.bones, bones = this.bones;
    let vertices = this.vertices;
    if (!bones) {
      if (deform.length) vertices = deform;
      const bone = slot.bone, x = bone.worldX, y = bone.worldY, a = bone.a, b = bone.b, c = bone.c, d = bone.d;
      for (let v = start, w = offset; w < count; v += 2, w += stride) {
        const vx = vertices[v], vy = vertices[v + 1];
        out[w] = vx * a + vy * b + x;
        out[w + 1] = vx * c + vy * d + y;
      }
      return;
    }
    let v = 0, skip = 0;
    for (let i = 0; i < start; i += 2) { const n = bones[v]; v += n + 1; skip += n; }
    const useDeform = deform.length > 0;
    for (let w = offset, b = skip * 3, f = skip << 1; w < count; w += stride) {
      let wx = 0, wy = 0, n = bones[v++];
      n += v;
      for (; v < n; v++, b += 3, f += 2) {
        const bone = skelBones[bones[v]];
        const vx = vertices[b] + (useDeform ? deform[f] : 0), vy = vertices[b + 1] + (useDeform ? deform[f + 1] : 0), wt = vertices[b + 2];
        wx += (vx * bone.a + vy * bone.b + bone.worldX) * wt;
        wy += (vx * bone.c + vy * bone.d + bone.worldY) * wt;
      }
      out[w] = wx; out[w + 1] = wy;
    }
  }
}

class MeshAttachment extends VertexAttachment {
  constructor(name) {
    super(name);
    this.path = name; this.region = null; this.color = new Color();
    this.regionUVs = null; this.uvs = null; this.triangles = null; this.hullLength = 0;
    this.parentMesh = null; this.width = 0; this.height = 0;
  }
  // Region-space UVs to page UVs, honouring rotation and stripped whitespace.
  updateUVs() {
    const ruv = this.regionUVs, n = ruv.length;
    if (!this.uvs || this.uvs.length !== n) this.uvs = new Float32Array(n);
    const uvs = this.uvs, r = this.region;
    if (!r) { for (let i = 0; i < n; i++) uvs[i] = ruv[i]; return; }
    const tw = r.page.width, th = r.page.height;
    let u = r.u, v = r.v, w, h;
    switch (r.degrees) {
      case 90:
        u -= (r.originalHeight - r.offsetY - r.height) / tw;
        v -= (r.originalWidth - r.offsetX - r.width) / th;
        w = r.originalHeight / tw; h = r.originalWidth / th;
        for (let i = 0; i < n; i += 2) { uvs[i] = u + ruv[i + 1] * w; uvs[i + 1] = v + (1 - ruv[i]) * h; }
        return;
      case 180:
        u -= (r.originalWidth - r.offsetX - r.width) / tw;
        v -= r.offsetY / th;
        w = r.originalWidth / tw; h = r.originalHeight / th;
        for (let i = 0; i < n; i += 2) { uvs[i] = u + (1 - ruv[i]) * w; uvs[i + 1] = v + (1 - ruv[i + 1]) * h; }
        return;
      case 270:
        u -= r.offsetY / tw;
        v -= r.offsetX / th;
        w = r.originalHeight / tw; h = r.originalWidth / th;
        for (let i = 0; i < n; i += 2) { uvs[i] = u + (1 - ruv[i + 1]) * w; uvs[i + 1] = v + ruv[i] * h; }
        return;
    }
    u -= r.offsetX / tw;
    v -= (r.originalHeight - r.offsetY - r.height) / th;
    w = r.originalWidth / tw; h = r.originalHeight / th;
    for (let i = 0; i < n; i += 2) { uvs[i] = u + ruv[i] * w; uvs[i + 1] = v + ruv[i + 1] * h; }
  }
  setParentMesh(p) {
    this.parentMesh = p;
    if (!p) return;
    this.bones = p.bones; this.vertices = p.vertices; this.worldVerticesLength = p.worldVerticesLength;
    this.regionUVs = p.regionUVs; this.triangles = p.triangles; this.hullLength = p.hullLength;
  }
}
class PathAttachment extends VertexAttachment {
  constructor(name) { super(name); this.lengths = null; this.closed = false; this.constantSpeed = false; }
}
class ClippingAttachment extends VertexAttachment {
  constructor(name) { super(name); this.endSlot = null; }
}
class BoundingBoxAttachment extends VertexAttachment {}
class PointAttachment extends Attachment {
  constructor(name) { super(name); this.x = 0; this.y = 0; this.rotation = 0; }
}
Object.assign(TK, { Attachment, RegionAttachment, VertexAttachment, MeshAttachment, PathAttachment, ClippingAttachment, BoundingBoxAttachment, PointAttachment });

// Attaches atlas regions to region and mesh attachments by their path.
class AtlasLoader {
  constructor(atlas) { this.atlas = atlas; this.missing = []; }
  find(path) {
    const r = this.atlas && this.atlas.findRegion(path);
    if (!r && this.missing.length < 50) this.missing.push(path);
    return r;
  }
  region(name, path) {
    const a = new RegionAttachment(name);
    a.path = path;
    const r = this.find(path);
    if (r) a.setRegion(r);
    a.region = r;
    return a;
  }
  mesh(name, path) {
    const a = new MeshAttachment(name);
    a.path = path;
    a.region = this.find(path);
    return a;
  }
}

// ---------------------------------------------------------------- Curves and timelines

// Bezier curves are stored like the editor exports them: per frame, a type then 9 sampled (x, y) points.
const LINEAR = 0, STEPPED = 1, BEZIER = 2, BEZIER_SIZE = 19;

class CurveTimeline {
  constructor(frameCount) { this.curves = new Float32Array(Math.max(0, frameCount - 1) * BEZIER_SIZE); }
  setStepped(i) { this.curves[i * BEZIER_SIZE] = STEPPED; }
  setCurve(i, cx1, cy1, cx2, cy2) {
    const tmpx = (-cx1 * 2 + cx2) * 0.03, tmpy = (-cy1 * 2 + cy2) * 0.03;
    const dddfx = ((cx1 - cx2) * 3 + 1) * 0.006, dddfy = ((cy1 - cy2) * 3 + 1) * 0.006;
    let ddfx = tmpx * 2 + dddfx, ddfy = tmpy * 2 + dddfy;
    let dfx = cx1 * 0.3 + tmpx + dddfx * 0.16666667, dfy = cy1 * 0.3 + tmpy + dddfy * 0.16666667;
    let k = i * BEZIER_SIZE;
    const c = this.curves;
    c[k++] = BEZIER;
    let x = dfx, y = dfy;
    for (const n = k + BEZIER_SIZE - 1; k < n; k += 2) {
      c[k] = x; c[k + 1] = y;
      dfx += ddfx; dfy += ddfy; ddfx += dddfx; ddfy += dddfy;
      x += dfx; y += dfy;
    }
  }
  percent(i, p) {
    p = clamp(p, 0, 1);
    const c = this.curves;
    let k = i * BEZIER_SIZE;
    const type = c[k];
    if (type === LINEAR) return p;
    if (type === STEPPED) return 0;
    k++;
    let x = 0;
    for (const start = k, n = k + BEZIER_SIZE - 1; k < n; k += 2) {
      x = c[k];
      if (x >= p) {
        if (k === start) return c[k + 1] * p / x;
        const px = c[k - 2], py = c[k - 1];
        return py + (c[k + 1] - py) * (p - px) / (x - px);
      }
    }
    const y = c[k - 1];
    return y + (1 - y) * (p - x) / (1 - x);
  }
}

// Index (in floats) of the first frame after time; frames hold `entries` floats each, time first.
function nextFrame(frames, time, entries) {
  let lo = 0, hi = frames.length / entries - 1;
  if (hi === 0) return entries;
  let cur = hi >>> 1;
  for (;;) {
    if (frames[(cur + 1) * entries] <= time) lo = cur + 1; else hi = cur;
    if (lo === hi) return (lo + 1) * entries;
    cur = (lo + hi) >>> 1;
  }
}

// Shared by the keyed-value timelines: where time falls between frames.
// Returns the frame index (in floats) of the previous frame, or -1 before the first, and the eased percent.
function locate(tl, entries, time, out) {
  const f = tl.frames;
  if (time < f[0]) { out.prev = -1; return out; }
  if (time >= f[f.length - entries]) { out.prev = f.length - entries; out.next = -1; out.p = 0; return out; }
  const next = nextFrame(f, time, entries), prev = next - entries;
  out.prev = prev; out.next = next;
  out.p = tl.percent(prev / entries, (time - f[prev]) / (f[next] - f[prev]));
  return out;
}
const at = { prev: 0, next: 0, p: 0 };

class RotateTimeline extends CurveTimeline {
  constructor(n) { super(n); this.boneIndex = 0; this.frames = new Float32Array(n * 2); }
  setFrame(i, time, deg) { this.frames[i * 2] = time; this.frames[i * 2 + 1] = deg; }
  apply(skeleton, lastTime, time, events, alpha, blend) {
    const bone = skeleton.bones[this.boneIndex];
    if (!bone.active) return;
    const f = this.frames;
    locate(this, 2, time, at);
    if (at.prev < 0) { if (blend === MixBlend.setup) bone.rotation = bone.data.rotation; return; }
    let r = f[at.prev + 1];
    if (at.next >= 0) r += wrap180(f[at.next + 1] - r) * at.p;
    r += bone.data.rotation;   // keyed values are relative to the setup pose
    const base = blend === MixBlend.setup ? bone.data.rotation : bone.rotation;
    bone.rotation = base + wrap180(r - base) * alpha;
  }
}

class TranslateTimeline extends CurveTimeline {
  constructor(n) { super(n); this.boneIndex = 0; this.frames = new Float32Array(n * 3); }
  setFrame(i, time, x, y) { const k = i * 3; this.frames[k] = time; this.frames[k + 1] = x; this.frames[k + 2] = y; }
  keyed(time) {
    const f = this.frames;
    locate(this, 3, time, at);
    if (at.prev < 0) return null;
    let x = f[at.prev + 1], y = f[at.prev + 2];
    if (at.next >= 0) { x += (f[at.next + 1] - x) * at.p; y += (f[at.next + 2] - y) * at.p; }
    return [x, y];
  }
  apply(skeleton, lastTime, time, events, alpha, blend) {
    const bone = skeleton.bones[this.boneIndex];
    if (!bone.active) return;
    const k = this.keyed(time), d = bone.data;
    if (!k) { if (blend === MixBlend.setup) { bone.x = d.x; bone.y = d.y; } return; }
    const bx = blend === MixBlend.setup ? d.x : bone.x, by = blend === MixBlend.setup ? d.y : bone.y;
    bone.x = bx + (d.x + k[0] - bx) * alpha;
    bone.y = by + (d.y + k[1] - by) * alpha;
  }
}
class ScaleTimeline extends TranslateTimeline {
  apply(skeleton, lastTime, time, events, alpha, blend) {
    const bone = skeleton.bones[this.boneIndex];
    if (!bone.active) return;
    const k = this.keyed(time), d = bone.data;
    if (!k) { if (blend === MixBlend.setup) { bone.scaleX = d.scaleX; bone.scaleY = d.scaleY; } return; }
    const x = k[0] * d.scaleX, y = k[1] * d.scaleY;   // keyed scale multiplies the setup scale
    if (alpha === 1) { bone.scaleX = x; bone.scaleY = y; return; }
    const bx = blend === MixBlend.setup ? d.scaleX : bone.scaleX, by = blend === MixBlend.setup ? d.scaleY : bone.scaleY;
    bone.scaleX = bx + (x - bx) * alpha;
    bone.scaleY = by + (y - by) * alpha;
  }
}
class ShearTimeline extends TranslateTimeline {
  apply(skeleton, lastTime, time, events, alpha, blend) {
    const bone = skeleton.bones[this.boneIndex];
    if (!bone.active) return;
    const k = this.keyed(time), d = bone.data;
    if (!k) { if (blend === MixBlend.setup) { bone.shearX = d.shearX; bone.shearY = d.shearY; } return; }
    const bx = blend === MixBlend.setup ? d.shearX : bone.shearX, by = blend === MixBlend.setup ? d.shearY : bone.shearY;
    bone.shearX = bx + (d.shearX + k[0] - bx) * alpha;
    bone.shearY = by + (d.shearY + k[1] - by) * alpha;
  }
}

class ColorTimeline extends CurveTimeline {
  constructor(n) { super(n); this.slotIndex = 0; this.frames = new Float32Array(n * 5); }
  setFrame(i, time, r, g, b, a) { const k = i * 5, f = this.frames; f[k] = time; f[k + 1] = r; f[k + 2] = g; f[k + 3] = b; f[k + 4] = a; }
  apply(skeleton, lastTime, time, events, alpha, blend) {
    const slot = skeleton.slots[this.slotIndex];
    if (!slot.bone.active) return;
    const f = this.frames, c = slot.color;
    locate(this, 5, time, at);
    if (at.prev < 0) { if (blend === MixBlend.setup) c.copy(slot.data.color); return; }
    const v = i => at.next < 0 ? f[at.prev + i] : f[at.prev + i] + (f[at.next + i] - f[at.prev + i]) * at.p;
    const r = v(1), g = v(2), b = v(3), a = v(4);
    if (alpha === 1) { c.set(r, g, b, a); return; }
    if (blend === MixBlend.setup) c.copy(slot.data.color);
    c.set(c.r + (r - c.r) * alpha, c.g + (g - c.g) * alpha, c.b + (b - c.b) * alpha, c.a + (a - c.a) * alpha);
  }
}
class TwoColorTimeline extends CurveTimeline {
  constructor(n) { super(n); this.slotIndex = 0; this.frames = new Float32Array(n * 8); }
  setFrame(i, time, r, g, b, a, r2, g2, b2) {
    const k = i * 8, f = this.frames;
    f[k] = time; f[k + 1] = r; f[k + 2] = g; f[k + 3] = b; f[k + 4] = a; f[k + 5] = r2; f[k + 6] = g2; f[k + 7] = b2;
  }
  apply(skeleton, lastTime, time, events, alpha, blend) {
    const slot = skeleton.slots[this.slotIndex];
    if (!slot.bone.active) return;
    const f = this.frames, c = slot.color, d = slot.darkColor;
    locate(this, 8, time, at);
    if (at.prev < 0) {
      if (blend === MixBlend.setup) { c.copy(slot.data.color); if (d && slot.data.darkColor) d.copy(slot.data.darkColor); }
      return;
    }
    const v = i => at.next < 0 ? f[at.prev + i] : f[at.prev + i] + (f[at.next + i] - f[at.prev + i]) * at.p;
    const k = [v(1), v(2), v(3), v(4), v(5), v(6), v(7)];
    if (blend === MixBlend.setup && alpha < 1) { c.copy(slot.data.color); if (d && slot.data.darkColor) d.copy(slot.data.darkColor); }
    c.set(c.r + (k[0] - c.r) * alpha, c.g + (k[1] - c.g) * alpha, c.b + (k[2] - c.b) * alpha, c.a + (k[3] - c.a) * alpha);
    if (d) d.set(d.r + (k[4] - d.r) * alpha, d.g + (k[5] - d.g) * alpha, d.b + (k[6] - d.b) * alpha, 1);
  }
}

class AttachmentTimeline {
  constructor(n) { this.slotIndex = 0; this.frames = new Float32Array(n); this.attachmentNames = new Array(n).fill(null); }
  setFrame(i, time, name) { this.frames[i] = time; this.attachmentNames[i] = name; }
  apply(skeleton, lastTime, time, events, alpha, blend, direction) {
    const slot = skeleton.slots[this.slotIndex];
    if (!slot.bone.active) return;
    const f = this.frames;
    if (direction === MixDirection.mixOut || time < f[0]) {
      if (blend === MixBlend.setup || blend === MixBlend.first) slot.setToSetupAttachment();
      return;
    }
    const i = time >= f[f.length - 1] ? f.length - 1 : nextFrame(f, time, 1) - 1;
    const name = this.attachmentNames[i];
    slot.setAttachment(name == null ? null : skeleton.getAttachment(this.slotIndex, name));
  }
}

class DeformTimeline extends CurveTimeline {
  constructor(n) { super(n); this.slotIndex = 0; this.attachment = null; this.frames = new Float32Array(n); this.frameVertices = new Array(n); }
  setFrame(i, time, vertices) { this.frames[i] = time; this.frameVertices[i] = vertices; }
  apply(skeleton, lastTime, time, events, alpha, blend) {
    const slot = skeleton.slots[this.slotIndex];
    if (!slot.bone.active) return;
    const att = slot.attachment;
    if (!(att instanceof VertexAttachment) || att.deformAttachment !== this.attachment) return;
    const f = this.frames, fv = this.frameVertices, n = fv[0].length;
    const weighted = !!att.bones, setupV = att.vertices;
    if (time < f[0]) { if (blend === MixBlend.setup) slot.deform.length = 0; return; }
    // Unset deform starts from the setup shape (zero offsets for weighted meshes).
    if (slot.deform.length !== n) {
      const empty = slot.deform.length === 0;
      slot.deform.length = n;
      for (let i = 0; i < n; i++) slot.deform[i] = empty && !weighted ? setupV[i] : 0;
    } else if (blend === MixBlend.setup) {
      for (let i = 0; i < n; i++) slot.deform[i] = weighted ? 0 : setupV[i];
    }
    const deform = slot.deform;
    let a, b = null, p = 0;
    if (time >= f[f.length - 1]) a = fv[f.length - 1];
    else {
      const next = nextFrame(f, time, 1), prev = next - 1;
      a = fv[prev]; b = fv[next];
      p = this.percent(prev, (time - f[prev]) / (f[next] - f[prev]));
    }
    for (let i = 0; i < n; i++) {
      const v = b ? a[i] + (b[i] - a[i]) * p : a[i];
      deform[i] = alpha === 1 ? v : deform[i] + (v - deform[i]) * alpha;
    }
  }
}

class DrawOrderTimeline {
  constructor(n) { this.frames = new Float32Array(n); this.drawOrders = new Array(n).fill(null); }
  setFrame(i, time, order) { this.frames[i] = time; this.drawOrders[i] = order; }
  apply(skeleton, lastTime, time, events, alpha, blend, direction) {
    const f = this.frames, setup = () => { for (let i = 0; i < skeleton.slots.length; i++) skeleton.drawOrder[i] = skeleton.slots[i]; };
    if (direction === MixDirection.mixOut || time < f[0]) {
      if (blend === MixBlend.setup || blend === MixBlend.first) setup();
      return;
    }
    const i = time >= f[f.length - 1] ? f.length - 1 : nextFrame(f, time, 1) - 1;
    const order = this.drawOrders[i];
    if (!order) { setup(); return; }
    for (let k = 0; k < order.length; k++) skeleton.drawOrder[k] = skeleton.slots[order[k]];
  }
}

class EventTimeline {
  constructor(n) { this.frames = new Float32Array(n); this.events = new Array(n); }
  setFrame(i, event) { this.frames[i] = event.time; this.events[i] = event; }
  apply(skeleton, lastTime, time, events) {
    if (!events) return;
    const f = this.frames;
    for (let i = 0; i < f.length; i++) if (f[i] > lastTime && f[i] <= time) events.push(this.events[i]);
  }
}

class IkConstraintTimeline extends CurveTimeline {
  constructor(n) { super(n); this.index = 0; this.frames = new Float32Array(n * 6); }
  setFrame(i, time, mix, softness, bend, compress, stretch) {
    const k = i * 6, f = this.frames;
    f[k] = time; f[k + 1] = mix; f[k + 2] = softness; f[k + 3] = bend; f[k + 4] = compress ? 1 : 0; f[k + 5] = stretch ? 1 : 0;
  }
  apply(skeleton, lastTime, time, events, alpha, blend, direction) {
    const c = skeleton.ikConstraints[this.index];
    if (!c.active) return;
    const f = this.frames, d = c.data;
    locate(this, 6, time, at);
    if (at.prev < 0) {
      if (blend === MixBlend.setup) { c.mix = d.mix; c.softness = d.softness; c.bendDirection = d.bendDirection; c.compress = d.compress; c.stretch = d.stretch; }
      return;
    }
    let mix = f[at.prev + 1], soft = f[at.prev + 2];
    if (at.next >= 0) { mix += (f[at.next + 1] - mix) * at.p; soft += (f[at.next + 2] - soft) * at.p; }
    const bm = blend === MixBlend.setup ? d.mix : c.mix, bs = blend === MixBlend.setup ? d.softness : c.softness;
    c.mix = bm + (mix - bm) * alpha;
    c.softness = bs + (soft - bs) * alpha;
    if (direction === MixDirection.mixOut) { c.bendDirection = d.bendDirection; c.compress = d.compress; c.stretch = d.stretch; }
    else { c.bendDirection = f[at.prev + 3]; c.compress = f[at.prev + 4] !== 0; c.stretch = f[at.prev + 5] !== 0; }
  }
}

class TransformConstraintTimeline extends CurveTimeline {
  constructor(n) { super(n); this.index = 0; this.frames = new Float32Array(n * 5); }
  setFrame(i, time, r, t, s, sh) { const k = i * 5, f = this.frames; f[k] = time; f[k + 1] = r; f[k + 2] = t; f[k + 3] = s; f[k + 4] = sh; }
  apply(skeleton, lastTime, time, events, alpha, blend) {
    const c = skeleton.transformConstraints[this.index];
    if (!c.active) return;
    const f = this.frames, d = c.data;
    locate(this, 5, time, at);
    const keys = ['rotateMix', 'translateMix', 'scaleMix', 'shearMix'];
    if (at.prev < 0) { if (blend === MixBlend.setup) for (const k of keys) c[k] = d[k]; return; }
    keys.forEach((k, i) => {
      let v = f[at.prev + 1 + i];
      if (at.next >= 0) v += (f[at.next + 1 + i] - v) * at.p;
      const base = blend === MixBlend.setup ? d[k] : c[k];
      c[k] = base + (v - base) * alpha;
    });
  }
}

class PathConstraintPositionTimeline extends CurveTimeline {
  constructor(n) { super(n); this.index = 0; this.frames = new Float32Array(n * 2); this.key = 'position'; }
  setFrame(i, time, v) { this.frames[i * 2] = time; this.frames[i * 2 + 1] = v; }
  apply(skeleton, lastTime, time, events, alpha, blend) {
    const c = skeleton.pathConstraints[this.index];
    if (!c.active) return;
    const f = this.frames, k = this.key;
    locate(this, 2, time, at);
    if (at.prev < 0) { if (blend === MixBlend.setup) c[k] = c.data[k]; return; }
    let v = f[at.prev + 1];
    if (at.next >= 0) v += (f[at.next + 1] - v) * at.p;
    const base = blend === MixBlend.setup ? c.data[k] : c[k];
    c[k] = base + (v - base) * alpha;
  }
}
class PathConstraintSpacingTimeline extends PathConstraintPositionTimeline {
  constructor(n) { super(n); this.key = 'spacing'; }
}
class PathConstraintMixTimeline extends CurveTimeline {
  constructor(n) { super(n); this.index = 0; this.frames = new Float32Array(n * 3); }
  setFrame(i, time, r, t) { const k = i * 3; this.frames[k] = time; this.frames[k + 1] = r; this.frames[k + 2] = t; }
  apply(skeleton, lastTime, time, events, alpha, blend) {
    const c = skeleton.pathConstraints[this.index];
    if (!c.active) return;
    const f = this.frames, d = c.data;
    locate(this, 3, time, at);
    if (at.prev < 0) { if (blend === MixBlend.setup) { c.rotateMix = d.rotateMix; c.translateMix = d.translateMix; } return; }
    let r = f[at.prev + 1], t = f[at.prev + 2];
    if (at.next >= 0) { r += (f[at.next + 1] - r) * at.p; t += (f[at.next + 2] - t) * at.p; }
    const br = blend === MixBlend.setup ? d.rotateMix : c.rotateMix, bt = blend === MixBlend.setup ? d.translateMix : c.translateMix;
    c.rotateMix = br + (r - br) * alpha;
    c.translateMix = bt + (t - bt) * alpha;
  }
}

Object.assign(TK, {
  RotateTimeline, TranslateTimeline, ScaleTimeline, ShearTimeline, ColorTimeline, TwoColorTimeline,
  AttachmentTimeline, DeformTimeline, DrawOrderTimeline, EventTimeline, IkConstraintTimeline,
  TransformConstraintTimeline, PathConstraintPositionTimeline, PathConstraintSpacingTimeline, PathConstraintMixTimeline,
});

class Animation {
  constructor(name, timelines, duration) { this.name = name; this.timelines = timelines; this.duration = duration; }
  apply(skeleton, lastTime, time, loop, events, alpha, blend, direction) {
    if (loop && this.duration) { time %= this.duration; if (lastTime > 0) lastTime %= this.duration; }
    for (const t of this.timelines) t.apply(skeleton, lastTime, time, events, alpha, blend, direction);
  }
}
TK.Animation = Animation;

// ---------------------------------------------------------------- Binary reader (.skel, 3.8)

class BinaryInput {
  constructor(bytes) {
    this.bytes = bytes; this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = 0; this.strings = [];
    this.utf8 = new TextDecoder('utf-8');
  }
  byte() { return this.view.getInt8(this.pos++); }
  ubyte() { return this.view.getUint8(this.pos++); }
  bool() { return this.view.getInt8(this.pos++) !== 0; }
  short() { const v = this.view.getInt16(this.pos); this.pos += 2; return v; }
  int32() { const v = this.view.getInt32(this.pos); this.pos += 4; return v; }
  float() { const v = this.view.getFloat32(this.pos); this.pos += 4; return v; }
  varint(positive) {
    let b = this.ubyte(), r = b & 0x7f;
    if (b & 0x80) { b = this.ubyte(); r |= (b & 0x7f) << 7;
      if (b & 0x80) { b = this.ubyte(); r |= (b & 0x7f) << 14;
        if (b & 0x80) { b = this.ubyte(); r |= (b & 0x7f) << 21;
          if (b & 0x80) { b = this.ubyte(); r |= (b & 0x7f) << 28; } } } }
    // Signed 32-bit either way: "positive" values can still be negative (draw order offsets are).
    return positive ? r | 0 : ((r >>> 1) ^ -(r & 1));
  }
  string() {
    let n = this.varint(true);
    if (n === 0) return null;
    if (n === 1) return '';
    n--;
    const s = this.utf8.decode(this.bytes.subarray(this.pos, this.pos + n));
    this.pos += n;
    return s;
  }
  stringRef() { const i = this.varint(true); return i === 0 ? null : this.strings[i - 1]; }
  floats(n) { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = this.float(); return a; }
  shorts() { const n = this.varint(true), a = new Uint16Array(n); for (let i = 0; i < n; i++) a[i] = this.short() & 0xffff; return a; }
}

function readSkel(bytes, loader) {
  const input = new BinaryInput(bytes), data = new SkeletonData();
  data.hash = input.string(); data.version = input.string();
  data.x = input.float(); data.y = input.float(); data.width = input.float(); data.height = input.float();
  const nonessential = input.bool();
  if (nonessential) { input.float(); input.string(); input.string(); }   // fps, images, audio
  for (let i = 0, n = input.varint(true); i < n; i++) input.strings.push(input.string());

  for (let i = 0, n = input.varint(true); i < n; i++) {
    const name = input.string(), parent = i === 0 ? null : data.bones[input.varint(true)];
    const b = new BoneData(i, name, parent);
    b.rotation = input.float(); b.x = input.float(); b.y = input.float();
    b.scaleX = input.float(); b.scaleY = input.float(); b.shearX = input.float(); b.shearY = input.float();
    b.length = input.float(); b.transformMode = input.varint(true); b.skinRequired = input.bool();
    if (nonessential) input.int32();
    data.bones.push(b);
  }
  for (let i = 0, n = input.varint(true); i < n; i++) {
    const name = input.string(), bone = data.bones[input.varint(true)];
    const s = new SlotData(i, name, bone);
    s.color = Color.rgba8888(input.int32());
    const dark = input.int32();
    if (dark !== -1) s.darkColor = Color.rgb888(dark);
    s.attachmentName = input.stringRef();
    s.blendMode = input.varint(true);
    data.slots.push(s);
  }
  for (let i = 0, n = input.varint(true); i < n; i++) {
    const c = new IkConstraintData(input.string());
    c.order = input.varint(true); c.skinRequired = input.bool();
    for (let k = 0, m = input.varint(true); k < m; k++) c.bones.push(data.bones[input.varint(true)]);
    c.target = data.bones[input.varint(true)];
    c.mix = input.float(); c.softness = input.float(); c.bendDirection = input.byte();
    c.compress = input.bool(); c.stretch = input.bool(); c.uniform = input.bool();
    data.ikConstraints.push(c);
  }
  for (let i = 0, n = input.varint(true); i < n; i++) {
    const c = new TransformConstraintData(input.string());
    c.order = input.varint(true); c.skinRequired = input.bool();
    for (let k = 0, m = input.varint(true); k < m; k++) c.bones.push(data.bones[input.varint(true)]);
    c.target = data.bones[input.varint(true)];
    c.local = input.bool(); c.relative = input.bool();
    c.offsetRotation = input.float(); c.offsetX = input.float(); c.offsetY = input.float();
    c.offsetScaleX = input.float(); c.offsetScaleY = input.float(); c.offsetShearY = input.float();
    c.rotateMix = input.float(); c.translateMix = input.float(); c.scaleMix = input.float(); c.shearMix = input.float();
    data.transformConstraints.push(c);
  }
  for (let i = 0, n = input.varint(true); i < n; i++) {
    const c = new PathConstraintData(input.string());
    c.order = input.varint(true); c.skinRequired = input.bool();
    for (let k = 0, m = input.varint(true); k < m; k++) c.bones.push(data.bones[input.varint(true)]);
    c.target = data.slots[input.varint(true)];
    c.positionMode = input.varint(true); c.spacingMode = input.varint(true); c.rotateMode = input.varint(true);
    c.offsetRotation = input.float(); c.position = input.float(); c.spacing = input.float();
    c.rotateMix = input.float(); c.translateMix = input.float();
    data.pathConstraints.push(c);
  }

  const linked = [];
  const def = readSkelSkin(input, data, true, nonessential, loader, linked);
  if (def) { data.defaultSkin = def; data.skins.push(def); }
  for (let i = 0, n = input.varint(true); i < n; i++) data.skins.push(readSkelSkin(input, data, false, nonessential, loader, linked));
  resolveLinked(data, linked);

  for (let i = 0, n = input.varint(true); i < n; i++) {
    const e = new EventData(input.stringRef());
    e.intValue = input.varint(false); e.floatValue = input.float(); e.stringValue = input.string();
    e.audioPath = input.string();
    if (e.audioPath) { e.volume = input.float(); e.balance = input.float(); }
    data.events.push(e);
  }
  for (let i = 0, n = input.varint(true); i < n; i++) data.animations.push(readSkelAnimation(input, input.string(), data));
  return data;
}

function readSkelSkin(input, data, isDefault, nonessential, loader, linked) {
  let skin, slotCount;
  if (isDefault) {
    slotCount = input.varint(true);
    if (slotCount === 0) return null;
    skin = new Skin('default');
  } else {
    skin = new Skin(input.stringRef());
    for (let i = 0, n = input.varint(true); i < n; i++) skin.bones.push(data.bones[input.varint(true)]);
    for (let i = 0, n = input.varint(true); i < n; i++) skin.constraints.push(data.ikConstraints[input.varint(true)]);
    for (let i = 0, n = input.varint(true); i < n; i++) skin.constraints.push(data.transformConstraints[input.varint(true)]);
    for (let i = 0, n = input.varint(true); i < n; i++) skin.constraints.push(data.pathConstraints[input.varint(true)]);
    slotCount = input.varint(true);
  }
  for (let i = 0; i < slotCount; i++) {
    const slotIndex = input.varint(true);
    for (let k = 0, n = input.varint(true); k < n; k++) {
      const key = input.stringRef();
      const a = readSkelAttachment(input, data, skin, slotIndex, key, nonessential, loader, linked);
      if (a) skin.setAttachment(slotIndex, key, a);
    }
  }
  return skin;
}

function readSkelVertices(input, count) {
  const len = count << 1;
  if (!input.bool()) return { bones: null, vertices: input.floats(len) };
  const bones = [], weights = [];
  for (let i = 0; i < count; i++) {
    const n = input.varint(true);
    bones.push(n);
    for (let k = 0; k < n; k++) {
      bones.push(input.varint(true));
      weights.push(input.float(), input.float(), input.float());
    }
  }
  return { bones: Int32Array.from(bones), vertices: Float32Array.from(weights) };
}

function readSkelAttachment(input, data, skin, slotIndex, key, nonessential, loader, linked) {
  const name = input.stringRef() || key;
  switch (input.byte()) {
    case 0: {   // region
      const path = input.stringRef() || name;
      const rotation = input.float(), x = input.float(), y = input.float(), sx = input.float(), sy = input.float();
      const w = input.float(), h = input.float(), color = input.int32();
      const a = loader.region(name, path);
      Object.assign(a, { rotation, x, y, scaleX: sx, scaleY: sy, width: w, height: h });
      a.color = Color.rgba8888(color);
      a.updateOffset();
      return a;
    }
    case 1: {   // bounding box
      const count = input.varint(true), v = readSkelVertices(input, count);
      if (nonessential) input.int32();
      const a = new BoundingBoxAttachment(name);
      a.bones = v.bones; a.vertices = v.vertices; a.worldVerticesLength = count << 1;
      return a;
    }
    case 2: {   // mesh
      const path = input.stringRef() || name, color = input.int32(), count = input.varint(true);
      const uvs = input.floats(count << 1), triangles = input.shorts(), v = readSkelVertices(input, count);
      const hull = input.varint(true);
      let w = 0, h = 0;
      if (nonessential) { input.shorts(); w = input.float(); h = input.float(); }
      const a = loader.mesh(name, path);
      a.color = Color.rgba8888(color);
      a.bones = v.bones; a.vertices = v.vertices; a.worldVerticesLength = count << 1;
      a.triangles = triangles; a.regionUVs = uvs; a.hullLength = hull << 1; a.width = w; a.height = h;
      a.updateUVs();
      return a;
    }
    case 3: {   // linked mesh
      const path = input.stringRef() || name, color = input.int32();
      const skinName = input.stringRef(), parent = input.stringRef(), inherit = input.bool();
      if (nonessential) { input.float(); input.float(); }
      const a = loader.mesh(name, path);
      a.color = Color.rgba8888(color);
      linked.push({ mesh: a, skin: skinName, slotIndex, parent, inherit });
      return a;
    }
    case 4: {   // path
      const closed = input.bool(), constantSpeed = input.bool(), count = input.varint(true);
      const v = readSkelVertices(input, count), lengths = input.floats(count / 3 | 0);
      if (nonessential) input.int32();
      const a = new PathAttachment(name);
      Object.assign(a, { closed, constantSpeed, bones: v.bones, vertices: v.vertices, worldVerticesLength: count << 1, lengths });
      return a;
    }
    case 5: {   // point
      const a = new PointAttachment(name);
      a.rotation = input.float(); a.x = input.float(); a.y = input.float();
      if (nonessential) input.int32();
      return a;
    }
    case 6: {   // clipping
      const end = input.varint(true), count = input.varint(true), v = readSkelVertices(input, count);
      if (nonessential) input.int32();
      const a = new ClippingAttachment(name);
      a.bones = v.bones; a.vertices = v.vertices; a.worldVerticesLength = count << 1; a.endSlot = data.slots[end];
      return a;
    }
  }
  throw new Error('Unknown attachment type in ' + key);
}

function resolveLinked(data, linked) {
  for (const l of linked) {
    const skin = l.skin == null ? data.defaultSkin : data.findSkin(l.skin);
    const parent = skin && skin.getAttachment(l.slotIndex, l.parent);
    if (!parent) throw new Error('Linked mesh parent not found: ' + l.parent);
    l.mesh.deformAttachment = l.inherit ? parent : l.mesh;
    l.mesh.setParentMesh(parent);
    l.mesh.updateUVs();
  }
}

function readSkelCurve(input, i, tl) {
  switch (input.byte()) {
    case STEPPED: tl.setStepped(i); break;
    case BEZIER: tl.setCurve(i, input.float(), input.float(), input.float(), input.float()); break;
  }
}

function readSkelAnimation(input, name, data) {
  const tls = [];
  let duration = 0;
  const last = (tl, entries) => { duration = Math.max(duration, tl.frames[tl.frames.length - entries]); };

  for (let i = 0, n = input.varint(true); i < n; i++) {
    const slotIndex = input.varint(true);
    for (let k = 0, m = input.varint(true); k < m; k++) {
      const type = input.byte(), count = input.varint(true);
      if (type === 0) {
        const tl = new AttachmentTimeline(count);
        tl.slotIndex = slotIndex;
        for (let f = 0; f < count; f++) tl.setFrame(f, input.float(), input.stringRef());
        tls.push(tl); last(tl, 1);
      } else if (type === 1) {
        const tl = new ColorTimeline(count);
        tl.slotIndex = slotIndex;
        for (let f = 0; f < count; f++) {
          const t = input.float(), c = Color.rgba8888(input.int32());
          tl.setFrame(f, t, c.r, c.g, c.b, c.a);
          if (f < count - 1) readSkelCurve(input, f, tl);
        }
        tls.push(tl); last(tl, 5);
      } else if (type === 2) {
        const tl = new TwoColorTimeline(count);
        tl.slotIndex = slotIndex;
        for (let f = 0; f < count; f++) {
          const t = input.float(), c = Color.rgba8888(input.int32()), d = Color.rgb888(input.int32());
          tl.setFrame(f, t, c.r, c.g, c.b, c.a, d.r, d.g, d.b);
          if (f < count - 1) readSkelCurve(input, f, tl);
        }
        tls.push(tl); last(tl, 8);
      }
    }
  }
  for (let i = 0, n = input.varint(true); i < n; i++) {
    const boneIndex = input.varint(true);
    for (let k = 0, m = input.varint(true); k < m; k++) {
      const type = input.byte(), count = input.varint(true);
      if (type === 0) {
        const tl = new RotateTimeline(count);
        tl.boneIndex = boneIndex;
        for (let f = 0; f < count; f++) {
          tl.setFrame(f, input.float(), input.float());
          if (f < count - 1) readSkelCurve(input, f, tl);
        }
        tls.push(tl); last(tl, 2);
      } else {
        const tl = type === 1 ? new TranslateTimeline(count) : type === 2 ? new ScaleTimeline(count) : new ShearTimeline(count);
        tl.boneIndex = boneIndex;
        for (let f = 0; f < count; f++) {
          tl.setFrame(f, input.float(), input.float(), input.float());
          if (f < count - 1) readSkelCurve(input, f, tl);
        }
        tls.push(tl); last(tl, 3);
      }
    }
  }
  for (let i = 0, n = input.varint(true); i < n; i++) {
    const index = input.varint(true), count = input.varint(true);
    const tl = new IkConstraintTimeline(count);
    tl.index = index;
    for (let f = 0; f < count; f++) {
      tl.setFrame(f, input.float(), input.float(), input.float(), input.byte(), input.bool(), input.bool());
      if (f < count - 1) readSkelCurve(input, f, tl);
    }
    tls.push(tl); last(tl, 6);
  }
  for (let i = 0, n = input.varint(true); i < n; i++) {
    const index = input.varint(true), count = input.varint(true);
    const tl = new TransformConstraintTimeline(count);
    tl.index = index;
    for (let f = 0; f < count; f++) {
      tl.setFrame(f, input.float(), input.float(), input.float(), input.float(), input.float());
      if (f < count - 1) readSkelCurve(input, f, tl);
    }
    tls.push(tl); last(tl, 5);
  }
  for (let i = 0, n = input.varint(true); i < n; i++) {
    const index = input.varint(true);
    for (let k = 0, m = input.varint(true); k < m; k++) {
      const type = input.byte(), count = input.varint(true);
      if (type === 2) {
        const tl = new PathConstraintMixTimeline(count);
        tl.index = index;
        for (let f = 0; f < count; f++) {
          tl.setFrame(f, input.float(), input.float(), input.float());
          if (f < count - 1) readSkelCurve(input, f, tl);
        }
        tls.push(tl); last(tl, 3);
      } else {
        const tl = type === 1 ? new PathConstraintSpacingTimeline(count) : new PathConstraintPositionTimeline(count);
        tl.index = index;
        for (let f = 0; f < count; f++) {
          tl.setFrame(f, input.float(), input.float());
          if (f < count - 1) readSkelCurve(input, f, tl);
        }
        tls.push(tl); last(tl, 2);
      }
    }
  }
  for (let i = 0, n = input.varint(true); i < n; i++) {
    const skin = data.skins[input.varint(true)];
    for (let k = 0, m = input.varint(true); k < m; k++) {
      const slotIndex = input.varint(true);
      for (let j = 0, o = input.varint(true); j < o; j++) {
        const att = skin.getAttachment(slotIndex, input.stringRef());
        const weighted = !!att.bones, setup = att.vertices;
        const len = weighted ? setup.length / 3 * 2 : setup.length;
        const count = input.varint(true), tl = new DeformTimeline(count);
        tl.slotIndex = slotIndex; tl.attachment = att;
        for (let f = 0; f < count; f++) {
          const t = input.float();
          let end = input.varint(true), deform;
          if (end === 0) deform = weighted ? new Float32Array(len) : setup;
          else {
            deform = new Float32Array(len);
            const start = input.varint(true);
            end += start;
            for (let v = start; v < end; v++) deform[v] = input.float();
            if (!weighted) for (let v = 0; v < len; v++) deform[v] += setup[v];
          }
          tl.setFrame(f, t, deform);
          if (f < count - 1) readSkelCurve(input, f, tl);
        }
        tls.push(tl); last(tl, 1);
      }
    }
  }
  const orders = input.varint(true);
  if (orders > 0) {
    const tl = new DrawOrderTimeline(orders), slotCount = data.slots.length;
    for (let i = 0; i < orders; i++) {
      const t = input.float(), offsets = input.varint(true);
      const order = new Int32Array(slotCount).fill(-1), unchanged = new Int32Array(slotCount - offsets);
      let orig = 0, un = 0;
      for (let k = 0; k < offsets; k++) {
        const slotIndex = input.varint(true);
        while (orig !== slotIndex) unchanged[un++] = orig++;
        order[orig + input.varint(true)] = orig++;
      }
      while (orig < slotCount) unchanged[un++] = orig++;
      for (let k = slotCount - 1; k >= 0; k--) if (order[k] === -1) order[k] = unchanged[--un];
      tl.setFrame(i, t, order);
    }
    tls.push(tl); last(tl, 1);
  }
  const eventCount = input.varint(true);
  if (eventCount > 0) {
    const tl = new EventTimeline(eventCount);
    for (let i = 0; i < eventCount; i++) {
      const time = input.float(), ed = data.events[input.varint(true)];
      const e = { time, data: ed, intValue: input.varint(false), floatValue: input.float(), stringValue: null };
      e.stringValue = input.bool() ? input.string() : ed.stringValue;
      if (ed.audioPath) { e.volume = input.float(); e.balance = input.float(); }
      tl.setFrame(i, e);
    }
    tls.push(tl); last(tl, 1);
  }
  return new Animation(name, tls, duration);
}

// ---------------------------------------------------------------- JSON reader (3.8)

function readJson(json, loader) {
  const root = typeof json === 'string' ? JSON.parse(json) : json, data = new SkeletonData();
  const sk = root.skeleton || {};
  data.hash = sk.hash || null; data.version = sk.spine || null;
  data.x = sk.x || 0; data.y = sk.y || 0; data.width = sk.width || 0; data.height = sk.height || 0;
  const num = (v, d) => v === undefined ? d : v;
  const modes = { normal: 0, onlytranslation: 1, norotationorreflection: 2, noscale: 3, noscaleorreflection: 4 };
  const blends = { normal: 0, additive: 1, multiply: 2, screen: 3 };

  (root.bones || []).forEach((b, i) => {
    const bd = new BoneData(i, b.name, b.parent ? data.findBone(b.parent) : null);
    bd.length = num(b.length, 0); bd.x = num(b.x, 0); bd.y = num(b.y, 0); bd.rotation = num(b.rotation, 0);
    bd.scaleX = num(b.scaleX, 1); bd.scaleY = num(b.scaleY, 1); bd.shearX = num(b.shearX, 0); bd.shearY = num(b.shearY, 0);
    bd.transformMode = modes[(b.transform || 'normal').toLowerCase()] || 0;
    bd.skinRequired = !!b.skin;
    data.bones.push(bd);
  });
  (root.slots || []).forEach((s, i) => {
    const sd = new SlotData(i, s.name, data.findBone(s.bone));
    if (s.color) sd.color = Color.hex(s.color);
    if (s.dark) sd.darkColor = Color.hex(s.dark);
    sd.attachmentName = s.attachment === undefined ? null : s.attachment;
    sd.blendMode = blends[(s.blend || 'normal').toLowerCase()] || 0;
    data.slots.push(sd);
  });
  for (const c of root.ik || []) {
    const d = new IkConstraintData(c.name);
    d.order = num(c.order, 0); d.skinRequired = !!c.skin;
    d.bones = (c.bones || []).map(n => data.findBone(n)); d.target = data.findBone(c.target);
    d.mix = num(c.mix, 1); d.softness = num(c.softness, 0); d.bendDirection = num(c.bendPositive, true) ? 1 : -1;
    d.compress = !!c.compress; d.stretch = !!c.stretch; d.uniform = !!c.uniform;
    data.ikConstraints.push(d);
  }
  for (const c of root.transform || []) {
    const d = new TransformConstraintData(c.name);
    d.order = num(c.order, 0); d.skinRequired = !!c.skin;
    d.bones = (c.bones || []).map(n => data.findBone(n)); d.target = data.findBone(c.target);
    d.local = !!c.local; d.relative = !!c.relative;
    d.offsetRotation = num(c.rotation, 0); d.offsetX = num(c.x, 0); d.offsetY = num(c.y, 0);
    d.offsetScaleX = num(c.scaleX, 0); d.offsetScaleY = num(c.scaleY, 0); d.offsetShearY = num(c.shearY, 0);
    d.rotateMix = num(c.rotateMix, 1); d.translateMix = num(c.translateMix, 1); d.scaleMix = num(c.scaleMix, 1); d.shearMix = num(c.shearMix, 1);
    data.transformConstraints.push(d);
  }
  for (const c of root.path || []) {
    const d = new PathConstraintData(c.name);
    d.order = num(c.order, 0); d.skinRequired = !!c.skin;
    d.bones = (c.bones || []).map(n => data.findBone(n)); d.target = data.findSlot(c.target);
    d.positionMode = { fixed: 0, percent: 1 }[(c.positionMode || 'percent').toLowerCase()];
    d.spacingMode = { length: 0, fixed: 1, percent: 2 }[(c.spacingMode || 'length').toLowerCase()];
    d.rotateMode = { tangent: 0, chain: 1, chainscale: 2 }[(c.rotateMode || 'tangent').toLowerCase()];
    d.offsetRotation = num(c.rotation, 0); d.position = num(c.position, 0); d.spacing = num(c.spacing, 0);
    d.rotateMix = num(c.rotateMix, 1); d.translateMix = num(c.translateMix, 1);
    data.pathConstraints.push(d);
  }

  const linked = [];
  let skins = root.skins || [];
  if (!Array.isArray(skins)) skins = Object.entries(skins).map(([name, attachments]) => ({ name, attachments }));   // 3.7 layout
  for (const s of skins) {
    const skin = new Skin(s.name);
    for (const n of s.bones || []) skin.bones.push(data.findBone(n));
    for (const n of s.ik || []) skin.constraints.push(data.ikConstraints.find(c => c.name === n));
    for (const n of s.transform || []) skin.constraints.push(data.transformConstraints.find(c => c.name === n));
    for (const n of s.path || []) skin.constraints.push(data.pathConstraints.find(c => c.name === n));
    for (const [slotName, atts] of Object.entries(s.attachments || {})) {
      const slot = data.findSlot(slotName);
      for (const [key, m] of Object.entries(atts)) {
        const a = readJsonAttachment(m, skin, slot.index, key, data, loader, linked);
        if (a) skin.setAttachment(slot.index, key, a);
      }
    }
    data.skins.push(skin);
    if (s.name === 'default') data.defaultSkin = skin;
  }
  resolveLinked(data, linked);
  for (const [name, e] of Object.entries(root.events || {})) {
    const d = new EventData(name);
    d.intValue = num(e.int, 0); d.floatValue = num(e.float, 0); d.stringValue = num(e.string, '');
    d.audioPath = e.audio || null; d.volume = num(e.volume, 1); d.balance = num(e.balance, 0);
    data.events.push(d);
  }
  for (const [name, a] of Object.entries(root.animations || {})) data.animations.push(readJsonAnimation(a, name, data));
  return data;
}

function jsonVertices(m, a, len) {
  a.worldVerticesLength = len;
  const v = m.vertices;
  if (v.length === len) { a.bones = null; a.vertices = Float32Array.from(v); return; }
  const bones = [], weights = [];
  for (let i = 0; i < v.length;) {
    const n = v[i++];
    bones.push(n);
    for (const end = i + n * 4; i < end; i += 4) { bones.push(v[i]); weights.push(v[i + 1], v[i + 2], v[i + 3]); }
  }
  a.bones = Int32Array.from(bones); a.vertices = Float32Array.from(weights);
}

function readJsonAttachment(m, skin, slotIndex, key, data, loader, linked) {
  const name = m.name || key, num = (v, d) => v === undefined ? d : v;
  switch ((m.type || 'region').toLowerCase()) {
    case 'region': {
      const a = loader.region(name, m.path || name);
      Object.assign(a, { x: num(m.x, 0), y: num(m.y, 0), scaleX: num(m.scaleX, 1), scaleY: num(m.scaleY, 1),
        rotation: num(m.rotation, 0), width: num(m.width, 32), height: num(m.height, 32) });
      if (m.color) a.color = Color.hex(m.color);
      a.updateOffset();
      return a;
    }
    case 'boundingbox': { const a = new BoundingBoxAttachment(name); jsonVertices(m, a, m.vertexCount << 1); return a; }
    case 'mesh': case 'linkedmesh': {
      const a = loader.mesh(name, m.path || name);
      if (m.color) a.color = Color.hex(m.color);
      a.width = num(m.width, 0); a.height = num(m.height, 0);
      if (m.parent) { linked.push({ mesh: a, skin: m.skin || null, slotIndex, parent: m.parent, inherit: num(m.deform, true) }); return a; }
      const uvs = Float32Array.from(m.uvs);
      jsonVertices(m, a, uvs.length);
      a.triangles = Uint16Array.from(m.triangles); a.regionUVs = uvs; a.hullLength = num(m.hull, 0) * 2;
      a.updateUVs();
      return a;
    }
    case 'path': {
      const a = new PathAttachment(name);
      a.closed = !!m.closed; a.constantSpeed = num(m.constantSpeed, true);
      jsonVertices(m, a, m.vertexCount << 1);
      a.lengths = Float32Array.from(m.lengths);
      return a;
    }
    case 'point': { const a = new PointAttachment(name); a.x = num(m.x, 0); a.y = num(m.y, 0); a.rotation = num(m.rotation, 0); return a; }
    case 'clipping': {
      const a = new ClippingAttachment(name);
      if (m.end) a.endSlot = data.findSlot(m.end);
      jsonVertices(m, a, m.vertexCount << 1);
      return a;
    }
  }
  return null;
}

function jsonCurve(tl, i, k) {
  const c = k.curve;
  if (c === undefined) return;
  if (c === 'stepped') tl.setStepped(i);
  else if (Array.isArray(c)) tl.setCurve(i, c[0], c[1], c[2], c[3]);
  else if (typeof c === 'number') tl.setCurve(i, c, k.c2 || 0, k.c3 === undefined ? 1 : k.c3, k.c4 === undefined ? 1 : k.c4);
}

function readJsonAnimation(map, name, data) {
  const tls = [];
  let duration = 0;
  const last = (tl, entries) => { duration = Math.max(duration, tl.frames[tl.frames.length - entries]); };
  const num = (v, d) => v === undefined ? d : v;
  for (const [slotName, tm] of Object.entries(map.slots || {})) {
    const slotIndex = data.findSlot(slotName).index;
    for (const [type, keys] of Object.entries(tm)) {
      if (type === 'attachment') {
        const tl = new AttachmentTimeline(keys.length);
        tl.slotIndex = slotIndex;
        keys.forEach((k, i) => tl.setFrame(i, num(k.time, 0), k.name === undefined ? null : k.name));
        tls.push(tl); last(tl, 1);
      } else if (type === 'color') {
        const tl = new ColorTimeline(keys.length);
        tl.slotIndex = slotIndex;
        keys.forEach((k, i) => { const c = Color.hex(k.color); tl.setFrame(i, num(k.time, 0), c.r, c.g, c.b, c.a); jsonCurve(tl, i, k); });
        tls.push(tl); last(tl, 5);
      } else if (type === 'twoColor') {
        const tl = new TwoColorTimeline(keys.length);
        tl.slotIndex = slotIndex;
        keys.forEach((k, i) => { const c = Color.hex(k.light), d = Color.hex(k.dark); tl.setFrame(i, num(k.time, 0), c.r, c.g, c.b, c.a, d.r, d.g, d.b); jsonCurve(tl, i, k); });
        tls.push(tl); last(tl, 8);
      }
    }
  }
  for (const [boneName, tm] of Object.entries(map.bones || {})) {
    const boneIndex = data.findBone(boneName).index;
    for (const [type, keys] of Object.entries(tm)) {
      if (type === 'rotate') {
        const tl = new RotateTimeline(keys.length);
        tl.boneIndex = boneIndex;
        keys.forEach((k, i) => { tl.setFrame(i, num(k.time, 0), num(k.angle, num(k.value, 0))); jsonCurve(tl, i, k); });
        tls.push(tl); last(tl, 2);
      } else if (type === 'translate' || type === 'scale' || type === 'shear') {
        const tl = type === 'translate' ? new TranslateTimeline(keys.length) : type === 'scale' ? new ScaleTimeline(keys.length) : new ShearTimeline(keys.length);
        const d = type === 'scale' ? 1 : 0;
        tl.boneIndex = boneIndex;
        keys.forEach((k, i) => { tl.setFrame(i, num(k.time, 0), num(k.x, d), num(k.y, d)); jsonCurve(tl, i, k); });
        tls.push(tl); last(tl, 3);
      }
    }
  }
  for (const [cname, keys] of Object.entries(map.ik || {})) {
    const tl = new IkConstraintTimeline(keys.length);
    tl.index = data.ikConstraints.findIndex(c => c.name === cname);
    keys.forEach((k, i) => {
      tl.setFrame(i, num(k.time, 0), num(k.mix, 1), num(k.softness, 0), num(k.bendPositive, true) ? 1 : -1, !!k.compress, !!k.stretch);
      jsonCurve(tl, i, k);
    });
    tls.push(tl); last(tl, 6);
  }
  for (const [cname, keys] of Object.entries(map.transform || {})) {
    const tl = new TransformConstraintTimeline(keys.length);
    tl.index = data.transformConstraints.findIndex(c => c.name === cname);
    keys.forEach((k, i) => {
      tl.setFrame(i, num(k.time, 0), num(k.rotateMix, 1), num(k.translateMix, 1), num(k.scaleMix, 1), num(k.shearMix, 1));
      jsonCurve(tl, i, k);
    });
    tls.push(tl); last(tl, 5);
  }
  for (const [cname, tm] of Object.entries(map.path || map.paths || {})) {
    const index = data.pathConstraints.findIndex(c => c.name === cname);
    for (const [type, keys] of Object.entries(tm)) {
      if (type === 'mix') {
        const tl = new PathConstraintMixTimeline(keys.length);
        tl.index = index;
        keys.forEach((k, i) => { tl.setFrame(i, num(k.time, 0), num(k.rotateMix, 1), num(k.translateMix, 1)); jsonCurve(tl, i, k); });
        tls.push(tl); last(tl, 3);
      } else if (type === 'position' || type === 'spacing') {
        const tl = type === 'spacing' ? new PathConstraintSpacingTimeline(keys.length) : new PathConstraintPositionTimeline(keys.length);
        tl.index = index;
        keys.forEach((k, i) => { tl.setFrame(i, num(k.time, 0), num(k[type], 0)); jsonCurve(tl, i, k); });
        tls.push(tl); last(tl, 2);
      }
    }
  }
  for (const [skinName, sm] of Object.entries(map.deform || {})) {
    const skin = data.findSkin(skinName);
    for (const [slotName, am] of Object.entries(sm)) {
      const slotIndex = data.findSlot(slotName).index;
      for (const [attName, keys] of Object.entries(am)) {
        const att = skin.getAttachment(slotIndex, attName);
        const weighted = !!att.bones, setup = att.vertices, len = weighted ? setup.length / 3 * 2 : setup.length;
        const tl = new DeformTimeline(keys.length);
        tl.slotIndex = slotIndex; tl.attachment = att;
        keys.forEach((k, i) => {
          let d;
          if (!k.vertices) d = weighted ? new Float32Array(len) : setup;
          else {
            d = new Float32Array(len);
            const start = num(k.offset, 0);
            for (let v = 0; v < k.vertices.length; v++) d[start + v] = k.vertices[v];
            if (!weighted) for (let v = 0; v < len; v++) d[v] += setup[v];
          }
          tl.setFrame(i, num(k.time, 0), d);
          jsonCurve(tl, i, k);
        });
        tls.push(tl); last(tl, 1);
      }
    }
  }
  const draw = map.drawOrder || map.draworder;
  if (draw && draw.length) {
    const tl = new DrawOrderTimeline(draw.length), slotCount = data.slots.length;
    draw.forEach((k, i) => {
      let order = null;
      if (k.offsets) {
        order = new Int32Array(slotCount).fill(-1);
        const unchanged = new Int32Array(slotCount - k.offsets.length);
        let orig = 0, un = 0;
        for (const o of k.offsets) {
          const slotIndex = data.findSlot(o.slot).index;
          while (orig !== slotIndex) unchanged[un++] = orig++;
          order[orig + o.offset] = orig++;
        }
        while (orig < slotCount) unchanged[un++] = orig++;
        for (let s = slotCount - 1; s >= 0; s--) if (order[s] === -1) order[s] = unchanged[--un];
      }
      tl.setFrame(i, num(k.time, 0), order);
    });
    tls.push(tl); last(tl, 1);
  }
  if (map.events && map.events.length) {
    const tl = new EventTimeline(map.events.length);
    map.events.forEach((k, i) => {
      const ed = data.findEvent(k.name);
      tl.setFrame(i, { time: num(k.time, 0), data: ed, intValue: num(k.int, ed.intValue), floatValue: num(k.float, ed.floatValue), stringValue: num(k.string, ed.stringValue) });
    });
    tls.push(tl); last(tl, 1);
  }
  return new Animation(name, tls, duration);
}

TK.readSkel = readSkel;
TK.readJson = readJson;

// ---------------------------------------------------------------- Runtime skeleton

class Bone {
  constructor(data, skeleton, parent) {
    this.data = data; this.skeleton = skeleton; this.parent = parent; this.children = [];
    this.x = 0; this.y = 0; this.rotation = 0; this.scaleX = 1; this.scaleY = 1; this.shearX = 0; this.shearY = 0;
    // The "applied" local transform: the last one used for the world transform (constraints change it).
    this.ax = 0; this.ay = 0; this.arotation = 0; this.ascaleX = 1; this.ascaleY = 1; this.ashearX = 0; this.ashearY = 0;
    this.appliedValid = false;
    this.a = 1; this.b = 0; this.c = 0; this.d = 1; this.worldX = 0; this.worldY = 0;
    this.sorted = false; this.active = false;
    this.setToSetupPose();
  }
  isActive() { return this.active; }
  setToSetupPose() {
    const d = this.data;
    this.x = d.x; this.y = d.y; this.rotation = d.rotation; this.scaleX = d.scaleX; this.scaleY = d.scaleY; this.shearX = d.shearX; this.shearY = d.shearY;
  }
  update() { this.updateWorldTransformWith(this.x, this.y, this.rotation, this.scaleX, this.scaleY, this.shearX, this.shearY); }
  updateWorldTransform() { this.update(); }
  updateWorldTransformWith(x, y, rotation, scaleX, scaleY, shearX, shearY) {
    this.ax = x; this.ay = y; this.arotation = rotation; this.ascaleX = scaleX; this.ascaleY = scaleY; this.ashearX = shearX; this.ashearY = shearY;
    this.appliedValid = true;
    const sk = this.skeleton, parent = this.parent;
    if (!parent) {
      const sx = sk.scaleX, sy = sk.scaleY, ry = rotation + 90 + shearY;
      this.a = cosDeg(rotation + shearX) * scaleX * sx; this.b = cosDeg(ry) * scaleY * sx;
      this.c = sinDeg(rotation + shearX) * scaleX * sy; this.d = sinDeg(ry) * scaleY * sy;
      this.worldX = x * sx + sk.x; this.worldY = y * sy + sk.y;
      return;
    }
    let pa = parent.a, pb = parent.b, pc = parent.c, pd = parent.d;
    this.worldX = pa * x + pb * y + parent.worldX;
    this.worldY = pc * x + pd * y + parent.worldY;
    switch (this.data.transformMode) {
      case TransformMode.normal: {
        const ry = rotation + 90 + shearY;
        const la = cosDeg(rotation + shearX) * scaleX, lb = cosDeg(ry) * scaleY, lc = sinDeg(rotation + shearX) * scaleX, ld = sinDeg(ry) * scaleY;
        this.a = pa * la + pb * lc; this.b = pa * lb + pb * ld; this.c = pc * la + pd * lc; this.d = pc * lb + pd * ld;
        return;
      }
      case TransformMode.onlyTranslation: {
        const ry = rotation + 90 + shearY;
        this.a = cosDeg(rotation + shearX) * scaleX; this.b = cosDeg(ry) * scaleY;
        this.c = sinDeg(rotation + shearX) * scaleX; this.d = sinDeg(ry) * scaleY;
        break;
      }
      case TransformMode.noRotationOrReflection: {
        let s = pa * pa + pc * pc, prx;
        if (s > 0.0001) {
          s = Math.abs(pa * pd - pb * pc) / s;
          pa /= sk.scaleX; pc /= sk.scaleY;
          pb = pc * s; pd = pa * s;
          prx = Math.atan2(pc, pa) * RAD;
        } else {
          pa = 0; pc = 0;
          prx = 90 - Math.atan2(pd, pb) * RAD;
        }
        const rx = rotation + shearX - prx, ry = rotation + shearY - prx + 90;
        const la = cosDeg(rx) * scaleX, lb = cosDeg(ry) * scaleY, lc = sinDeg(rx) * scaleX, ld = sinDeg(ry) * scaleY;
        this.a = pa * la - pb * lc; this.b = pa * lb - pb * ld; this.c = pc * la + pd * lc; this.d = pc * lb + pd * ld;
        break;
      }
      case TransformMode.noScale:
      case TransformMode.noScaleOrReflection: {
        const cos = cosDeg(rotation), sin = sinDeg(rotation);
        let za = (pa * cos + pb * sin) / sk.scaleX, zc = (pc * cos + pd * sin) / sk.scaleY;
        let s = Math.sqrt(za * za + zc * zc);
        if (s > 0.00001) s = 1 / s;
        za *= s; zc *= s;
        s = Math.sqrt(za * za + zc * zc);
        if (this.data.transformMode === TransformMode.noScale && (pa * pd - pb * pc < 0) !== (sk.scaleX < 0 !== sk.scaleY < 0)) s = -s;
        const r = Math.PI / 2 + Math.atan2(zc, za), zb = Math.cos(r) * s, zd = Math.sin(r) * s;
        const la = cosDeg(shearX) * scaleX, lb = cosDeg(90 + shearY) * scaleY, lc = sinDeg(shearX) * scaleX, ld = sinDeg(90 + shearY) * scaleY;
        this.a = za * la + zb * lc; this.b = za * lb + zb * ld; this.c = zc * la + zd * lc; this.d = zc * lb + zd * ld;
        break;
      }
    }
    this.a *= sk.scaleX; this.b *= sk.scaleX; this.c *= sk.scaleY; this.d *= sk.scaleY;
  }
  // Recover the applied local transform from the world transform (after a constraint changed it).
  updateAppliedTransform() {
    this.appliedValid = true;
    const p = this.parent;
    if (!p) {
      this.ax = this.worldX; this.ay = this.worldY;
      this.arotation = Math.atan2(this.c, this.a) * RAD;
      this.ascaleX = Math.sqrt(this.a * this.a + this.c * this.c);
      this.ascaleY = Math.sqrt(this.b * this.b + this.d * this.d);
      this.ashearX = 0;
      this.ashearY = Math.atan2(this.a * this.b + this.c * this.d, this.a * this.d - this.b * this.c) * RAD;
      return;
    }
    const pa = p.a, pb = p.b, pc = p.c, pd = p.d, pid = 1 / (pa * pd - pb * pc);
    const dx = this.worldX - p.worldX, dy = this.worldY - p.worldY;
    this.ax = dx * pd * pid - dy * pb * pid;
    this.ay = dy * pa * pid - dx * pc * pid;
    const ia = pid * pd, id = pid * pa, ib = pid * pb, ic = pid * pc;
    const ra = ia * this.a - ib * this.c, rb = ia * this.b - ib * this.d, rc = id * this.c - ic * this.a, rd = id * this.d - ic * this.b;
    this.ashearX = 0;
    this.ascaleX = Math.sqrt(ra * ra + rc * rc);
    if (this.ascaleX > 0.0001) {
      const det = ra * rd - rb * rc;
      this.ascaleY = det / this.ascaleX;
      this.ashearY = Math.atan2(ra * rb + rc * rd, det) * RAD;
      this.arotation = Math.atan2(rc, ra) * RAD;
    } else {
      this.ascaleX = 0;
      this.ascaleY = Math.sqrt(rb * rb + rd * rd);
      this.ashearY = 0;
      this.arotation = 90 - Math.atan2(rd, rb) * RAD;
    }
  }
  getWorldRotationX() { return Math.atan2(this.c, this.a) * RAD; }
  getWorldRotationY() { return Math.atan2(this.d, this.b) * RAD; }
  getWorldScaleX() { return Math.sqrt(this.a * this.a + this.c * this.c); }
  getWorldScaleY() { return Math.sqrt(this.b * this.b + this.d * this.d); }
  localToWorld(p) { const x = p.x, y = p.y; p.x = x * this.a + y * this.b + this.worldX; p.y = x * this.c + y * this.d + this.worldY; return p; }
  worldToLocal(p) {
    const inv = 1 / (this.a * this.d - this.b * this.c), x = p.x - this.worldX, y = p.y - this.worldY;
    p.x = (x * this.d - y * this.b) * inv; p.y = (y * this.a - x * this.c) * inv;
    return p;
  }
}

class Slot {
  constructor(data, bone) {
    this.data = data; this.bone = bone;
    this.color = data.color.clone();
    this.darkColor = data.darkColor ? data.darkColor.clone() : null;
    this.attachment = null; this.deform = [];
    this.setToSetupPose();
  }
  getAttachment() { return this.attachment; }
  setAttachment(a) {
    if (this.attachment === a) return;
    this.attachment = a;
    this.deform.length = 0;
  }
  setToSetupAttachment() {
    const n = this.data.attachmentName;
    this.setAttachment(n ? this.bone.skeleton.getAttachment(this.data.index, n) : null);
  }
  setToSetupPose() {
    this.color.copy(this.data.color);
    if (this.darkColor) this.darkColor.copy(this.data.darkColor);
    this.attachment = undefined;   // force: the deform is cleared even if the attachment is unchanged
    this.setToSetupAttachment();
  }
}

class IkConstraint {
  constructor(data, skeleton) {
    this.data = data; this.active = false;
    this.bones = data.bones.map(b => skeleton.bones[b.index]);
    this.target = skeleton.bones[data.target.index];
    this.mix = data.mix; this.softness = data.softness; this.bendDirection = data.bendDirection; this.compress = data.compress; this.stretch = data.stretch;
  }
  isActive() { return this.active; }
  setToSetupPose() { const d = this.data; this.mix = d.mix; this.softness = d.softness; this.bendDirection = d.bendDirection; this.compress = d.compress; this.stretch = d.stretch; }
  update() {
    const t = this.target, b = this.bones;
    if (b.length === 1) ik1(b[0], t.worldX, t.worldY, this.compress, this.stretch, this.data.uniform, this.mix);
    else if (b.length === 2) ik2(b[0], b[1], t.worldX, t.worldY, this.bendDirection, this.stretch, this.softness, this.mix);
  }
}

// One-bone IK: point the bone at the target, optionally stretching or compressing it to reach.
function ik1(bone, tx0, ty0, compress, stretch, uniform, alpha) {
  if (!bone.appliedValid) bone.updateAppliedTransform();
  const p = bone.parent;
  let pa = p.a, pb = p.b, pc = p.c, pd = p.d;
  let rot = -bone.ashearX - bone.arotation, tx, ty;
  const mode = bone.data.transformMode, sk = bone.skeleton;
  if (mode === TransformMode.onlyTranslation) { tx = tx0 - bone.worldX; ty = ty0 - bone.worldY; }
  else {
    if (mode === TransformMode.noRotationOrReflection) {
      const s = Math.abs(pa * pd - pb * pc) / (pa * pa + pc * pc), sa = pa / sk.scaleX, sc = pc / sk.scaleY;
      pb = -sc * s * sk.scaleX; pd = sa * s * sk.scaleY;
      rot += Math.atan2(sc, sa) * RAD;
    }
    const x = tx0 - p.worldX, y = ty0 - p.worldY, d = pa * pd - pb * pc;
    tx = (x * pd - y * pb) / d - bone.ax;
    ty = (y * pa - x * pc) / d - bone.ay;
  }
  rot += Math.atan2(ty, tx) * RAD;
  if (bone.ascaleX < 0) rot += 180;
  if (rot > 180) rot -= 360; else if (rot < -180) rot += 360;
  let sx = bone.ascaleX, sy = bone.ascaleY;
  if (compress || stretch) {
    if (mode === TransformMode.noScale || mode === TransformMode.noScaleOrReflection) { tx = tx0 - bone.worldX; ty = ty0 - bone.worldY; }
    const b = bone.data.length * sx, dd = Math.sqrt(tx * tx + ty * ty);
    if (((compress && dd < b) || (stretch && dd > b)) && b > 0.0001) {
      const s = (dd / b - 1) * alpha + 1;
      sx *= s;
      if (uniform) sy *= s;
    }
  }
  bone.updateWorldTransformWith(bone.ax, bone.ay, bone.arotation + rot * alpha, sx, sy, bone.ashearX, bone.ashearY);
}

// Two-bone IK: bend the parent and child so the child's tip reaches the target.
function ik2(parent, child, targetX, targetY, bendDir, stretch, softness, alpha) {
  if (alpha === 0) { child.update(); return; }
  if (!parent.appliedValid) parent.updateAppliedTransform();
  if (!child.appliedValid) child.updateAppliedTransform();
  const px = parent.ax, py = parent.ay;
  let psx = parent.ascaleX, sx = psx, psy = parent.ascaleY, csx = child.ascaleX;
  let os1, os2, s2;
  if (psx < 0) { psx = -psx; os1 = 180; s2 = -1; } else { os1 = 0; s2 = 1; }
  if (psy < 0) { psy = -psy; s2 = -s2; }
  if (csx < 0) { csx = -csx; os2 = 180; } else os2 = 0;
  const cx = child.ax;
  let cy, cwx, cwy, a = parent.a, b = parent.b, c = parent.c, d = parent.d;
  const u = Math.abs(psx - psy) <= 0.0001;
  if (!u) { cy = 0; cwx = a * cx + parent.worldX; cwy = c * cx + parent.worldY; }
  else { cy = child.ay; cwx = a * cx + b * cy + parent.worldX; cwy = c * cx + d * cy + parent.worldY; }
  const pp = parent.parent;
  a = pp.a; b = pp.b; c = pp.c; d = pp.d;
  const id = 1 / (a * d - b * c);
  let x = cwx - pp.worldX, y = cwy - pp.worldY;
  const dx = (x * d - y * b) * id - px, dy = (y * a - x * c) * id - py;
  const l1 = Math.sqrt(dx * dx + dy * dy);
  let l2 = child.data.length * csx, a1, a2;
  if (l1 < 0.0001) {
    ik1(parent, targetX, targetY, false, stretch, false, alpha);
    child.updateWorldTransformWith(cx, cy, 0, child.ascaleX, child.ascaleY, child.ashearX, child.ashearY);
    return;
  }
  x = targetX - pp.worldX; y = targetY - pp.worldY;
  let tx = (x * d - y * b) * id - px, ty = (y * a - x * c) * id - py;
  let dd = tx * tx + ty * ty;
  if (softness !== 0) {
    softness *= psx * (csx + 1) / 2;
    const td = Math.sqrt(dd), sd = td - l1 - l2 * psx + softness;
    if (sd > 0) {
      let p = Math.min(1, sd / (softness * 2)) - 1;
      p = (sd - softness * (1 - p * p)) / td;
      tx -= p * tx; ty -= p * ty;
      dd = tx * tx + ty * ty;
    }
  }
  outer: {
    if (u) {
      l2 *= psx;
      let cos = (dd - l1 * l1 - l2 * l2) / (2 * l1 * l2);
      if (cos < -1) cos = -1;
      else if (cos > 1) { cos = 1; if (stretch) sx *= (Math.sqrt(dd) / (l1 + l2) - 1) * alpha + 1; }
      a2 = Math.acos(cos) * bendDir;
      a = l1 + l2 * cos; b = l2 * Math.sin(a2);
      a1 = Math.atan2(ty * a - tx * b, tx * a + ty * b);
    } else {
      a = psx * l2; b = psy * l2;
      const aa = a * a, bb = b * b, ta = Math.atan2(ty, tx);
      c = bb * l1 * l1 + aa * dd - aa * bb;
      const c1 = -2 * bb * l1, c2 = bb - aa;
      d = c1 * c1 - 4 * c2 * c;
      if (d >= 0) {
        let q = Math.sqrt(d);
        if (c1 < 0) q = -q;
        q = -(c1 + q) / 2;
        const r0 = q / c2, r1 = c / q, r = Math.abs(r0) < Math.abs(r1) ? r0 : r1;
        if (r * r <= dd) {
          y = Math.sqrt(dd - r * r) * bendDir;
          a1 = ta - Math.atan2(y, r);
          a2 = Math.atan2(y / psy, (r - l1) / psx);
          break outer;
        }
      }
      let minAngle = Math.PI, minX = l1 - a, minDist = minX * minX, minY = 0;
      let maxAngle = 0, maxX = l1 + a, maxDist = maxX * maxX, maxY = 0;
      c = -a * l1 / (aa - bb);
      if (c >= -1 && c <= 1) {
        c = Math.acos(c);
        x = a * Math.cos(c) + l1; y = b * Math.sin(c);
        d = x * x + y * y;
        if (d < minDist) { minAngle = c; minDist = d; minX = x; minY = y; }
        if (d > maxDist) { maxAngle = c; maxDist = d; maxX = x; maxY = y; }
      }
      if (dd <= (minDist + maxDist) / 2) { a1 = ta - Math.atan2(minY * bendDir, minX); a2 = minAngle * bendDir; }
      else { a1 = ta - Math.atan2(maxY * bendDir, maxX); a2 = maxAngle * bendDir; }
    }
  }
  const os = Math.atan2(cy, cx) * s2;
  let rotation = parent.arotation;
  a1 = (a1 - os) * RAD + os1 - rotation;
  if (a1 > 180) a1 -= 360; else if (a1 < -180) a1 += 360;
  parent.updateWorldTransformWith(px, py, rotation + a1 * alpha, sx, parent.ascaleY, 0, 0);
  rotation = child.arotation;
  a2 = ((a2 + os) * RAD - child.ashearX) * s2 + os2 - rotation;
  if (a2 > 180) a2 -= 360; else if (a2 < -180) a2 += 360;
  child.updateWorldTransformWith(cx, cy, rotation + a2 * alpha, child.ascaleX, child.ascaleY, child.ashearX, child.ashearY);
}

class TransformConstraint {
  constructor(data, skeleton) {
    this.data = data; this.active = false;
    this.bones = data.bones.map(b => skeleton.bones[b.index]);
    this.target = skeleton.bones[data.target.index];
    this.setToSetupPose();
  }
  isActive() { return this.active; }
  setToSetupPose() { const d = this.data; this.rotateMix = d.rotateMix; this.translateMix = d.translateMix; this.scaleMix = d.scaleMix; this.shearMix = d.shearMix; }
  update() {
    const d = this.data;
    if (d.local) { if (d.relative) this.relativeLocal(); else this.absoluteLocal(); }
    else if (d.relative) this.relativeWorld(); else this.absoluteWorld();
  }
  rotateBone(bone, r) {
    const cos = Math.cos(r), sin = Math.sin(r), a = bone.a, b = bone.b, c = bone.c, d = bone.d;
    bone.a = cos * a - sin * c; bone.b = cos * b - sin * d; bone.c = sin * a + cos * c; bone.d = sin * b + cos * d;
  }
  absoluteWorld() {
    const rm = this.rotateMix, tm = this.translateMix, sm = this.scaleMix, hm = this.shearMix, t = this.target, d = this.data;
    const ta = t.a, tb = t.b, tc = t.c, td = t.d, refl = ta * td - tb * tc > 0 ? DEG : -DEG;
    const offR = d.offsetRotation * refl, offShY = d.offsetShearY * refl;
    for (const bone of this.bones) {
      let modified = false;
      if (rm !== 0) {
        let r = Math.atan2(tc, ta) - Math.atan2(bone.c, bone.a) + offR;
        this.rotateBone(bone, wrapPi(r) * rm);
        modified = true;
      }
      if (tm !== 0) {
        const p = t.localToWorld({ x: d.offsetX, y: d.offsetY });
        bone.worldX += (p.x - bone.worldX) * tm;
        bone.worldY += (p.y - bone.worldY) * tm;
        modified = true;
      }
      if (sm > 0) {
        let s = Math.sqrt(bone.a * bone.a + bone.c * bone.c), ts = Math.sqrt(ta * ta + tc * tc);
        if (s > 0.00001) s = (s + (ts - s + d.offsetScaleX) * sm) / s;
        bone.a *= s; bone.c *= s;
        s = Math.sqrt(bone.b * bone.b + bone.d * bone.d); ts = Math.sqrt(tb * tb + td * td);
        if (s > 0.00001) s = (s + (ts - s + d.offsetScaleY) * sm) / s;
        bone.b *= s; bone.d *= s;
        modified = true;
      }
      if (hm > 0) {
        const b = bone.b, dd = bone.d, by = Math.atan2(dd, b);
        let r = Math.atan2(td, tb) - Math.atan2(tc, ta) - (by - Math.atan2(bone.c, bone.a));
        r = by + (wrapPi(r) + offShY) * hm;
        const s = Math.sqrt(b * b + dd * dd);
        bone.b = Math.cos(r) * s; bone.d = Math.sin(r) * s;
        modified = true;
      }
      if (modified) bone.appliedValid = false;
    }
  }
  relativeWorld() {
    const rm = this.rotateMix, tm = this.translateMix, sm = this.scaleMix, hm = this.shearMix, t = this.target, d = this.data;
    const ta = t.a, tb = t.b, tc = t.c, td = t.d, refl = ta * td - tb * tc > 0 ? DEG : -DEG;
    const offR = d.offsetRotation * refl, offShY = d.offsetShearY * refl;
    for (const bone of this.bones) {
      let modified = false;
      if (rm !== 0) { this.rotateBone(bone, wrapPi(Math.atan2(tc, ta) + offR) * rm); modified = true; }
      if (tm !== 0) {
        const p = t.localToWorld({ x: d.offsetX, y: d.offsetY });
        bone.worldX += p.x * tm; bone.worldY += p.y * tm;
        modified = true;
      }
      if (sm > 0) {
        let s = (Math.sqrt(ta * ta + tc * tc) - 1 + d.offsetScaleX) * sm + 1;
        bone.a *= s; bone.c *= s;
        s = (Math.sqrt(tb * tb + td * td) - 1 + d.offsetScaleY) * sm + 1;
        bone.b *= s; bone.d *= s;
        modified = true;
      }
      if (hm > 0) {
        const r0 = wrapPi(Math.atan2(td, tb) - Math.atan2(tc, ta));
        const b = bone.b, dd = bone.d;
        const r = Math.atan2(dd, b) + (r0 - Math.PI / 2 + offShY) * hm, s = Math.sqrt(b * b + dd * dd);
        bone.b = Math.cos(r) * s; bone.d = Math.sin(r) * s;
        modified = true;
      }
      if (modified) bone.appliedValid = false;
    }
  }
  absoluteLocal() {
    const rm = this.rotateMix, tm = this.translateMix, sm = this.scaleMix, hm = this.shearMix, t = this.target, d = this.data;
    if (!t.appliedValid) t.updateAppliedTransform();
    for (const bone of this.bones) {
      if (!bone.appliedValid) bone.updateAppliedTransform();
      let rotation = bone.arotation;
      if (rm !== 0) rotation += wrap180(t.arotation - rotation + d.offsetRotation) * rm;
      let x = bone.ax, y = bone.ay;
      if (tm !== 0) { x += (t.ax - x + d.offsetX) * tm; y += (t.ay - y + d.offsetY) * tm; }
      let scaleX = bone.ascaleX, scaleY = bone.ascaleY;
      if (sm !== 0) {
        if (scaleX > 0.00001) scaleX = (scaleX + (t.ascaleX - scaleX + d.offsetScaleX) * sm) / scaleX;
        if (scaleY > 0.00001) scaleY = (scaleY + (t.ascaleY - scaleY + d.offsetScaleY) * sm) / scaleY;
      }
      // The editor's runtimes (spine-unity included, which the game uses) add the shear mix to the
      // bone's local shearY, not to the pose used here, so it only shows up on later frames' poses.
      const shearY = bone.ashearY;
      if (hm !== 0) bone.shearY += wrap180(t.ashearY - shearY + d.offsetShearY) * hm;
      bone.updateWorldTransformWith(x, y, rotation, scaleX, scaleY, bone.ashearX, shearY);
    }
  }
  relativeLocal() {
    const rm = this.rotateMix, tm = this.translateMix, sm = this.scaleMix, hm = this.shearMix, t = this.target, d = this.data;
    if (!t.appliedValid) t.updateAppliedTransform();
    for (const bone of this.bones) {
      if (!bone.appliedValid) bone.updateAppliedTransform();
      let rotation = bone.arotation;
      if (rm !== 0) rotation += (t.arotation + d.offsetRotation) * rm;
      let x = bone.ax, y = bone.ay;
      if (tm !== 0) { x += (t.ax + d.offsetX) * tm; y += (t.ay + d.offsetY) * tm; }
      let scaleX = bone.ascaleX, scaleY = bone.ascaleY;
      if (sm !== 0) {
        if (scaleX > 0.00001) scaleX *= (t.ascaleX - 1 + d.offsetScaleX) * sm + 1;
        if (scaleY > 0.00001) scaleY *= (t.ascaleY - 1 + d.offsetScaleY) * sm + 1;
      }
      let shearY = bone.ashearY;
      if (hm !== 0) shearY += (t.ashearY + d.offsetShearY) * hm;
      bone.updateWorldTransformWith(x, y, rotation, scaleX, scaleY, bone.ashearX, shearY);
    }
  }
}

class PathConstraint {
  constructor(data, skeleton) {
    this.data = data; this.active = false;
    this.bones = data.bones.map(b => skeleton.bones[b.index]);
    this.target = skeleton.slots[data.target.index];
    this.spaces = []; this.positions = []; this.world = []; this.curves = []; this.lengths = []; this.segments = new Array(10).fill(0);   // full precision: the end of a path must land exactly on the last segment
    this.setToSetupPose();
  }
  isActive() { return this.active; }
  setToSetupPose() { const d = this.data; this.position = d.position; this.spacing = d.spacing; this.rotateMix = d.rotateMix; this.translateMix = d.translateMix; }
  update() {
    const path = this.target.attachment;
    if (!(path instanceof PathAttachment)) return;
    const rm = this.rotateMix, tm = this.translateMix, translate = tm > 0, rotate = rm > 0;
    if (!translate && !rotate) return;
    const d = this.data, percentSpacing = d.spacingMode === SpacingMode.percent;
    const tangents = d.rotateMode === RotateMode.tangent, scale = d.rotateMode === RotateMode.chainScale;
    const bones = this.bones, boneCount = bones.length, spacesCount = tangents ? boneCount : boneCount + 1;
    const spaces = this.spaces;
    spaces.length = spacesCount;
    const lengths = this.lengths;
    if (scale) lengths.length = boneCount;
    const spacing = this.spacing;
    spaces[0] = 0;
    if (scale || !percentSpacing) {
      const lengthSpacing = d.spacingMode === SpacingMode.length;
      for (let i = 0, n = spacesCount - 1; i < n;) {
        const bone = bones[i], setupLength = bone.data.length;
        if (setupLength < 0.00001) { if (scale) lengths[i] = 0; spaces[++i] = 0; }
        else if (percentSpacing) {
          if (scale) { const x = setupLength * bone.a, y = setupLength * bone.c; lengths[i] = Math.sqrt(x * x + y * y); }
          spaces[++i] = spacing;
        } else {
          const x = setupLength * bone.a, y = setupLength * bone.c, length = Math.sqrt(x * x + y * y);
          if (scale) lengths[i] = length;
          spaces[++i] = (lengthSpacing ? setupLength + spacing : spacing) * length / setupLength;
        }
      }
    } else for (let i = 1; i < spacesCount; i++) spaces[i] = spacing;

    const pos = this.computeWorldPositions(path, spacesCount, tangents, d.positionMode === PositionMode.percent, percentSpacing);
    let boneX = pos[0], boneY = pos[1], offsetRotation = d.offsetRotation, tip;
    if (offsetRotation === 0) tip = d.rotateMode === RotateMode.chain;
    else {
      tip = false;
      const p = this.target.bone;
      offsetRotation *= p.a * p.d - p.b * p.c > 0 ? DEG : -DEG;
    }
    for (let i = 0, p = 3; i < boneCount; i++, p += 3) {
      const bone = bones[i];
      bone.worldX += (boneX - bone.worldX) * tm;
      bone.worldY += (boneY - bone.worldY) * tm;
      const x = pos[p], y = pos[p + 1], dx = x - boneX, dy = y - boneY;
      if (scale) {
        const length = lengths[i];
        if (length !== 0) {
          const s = (Math.sqrt(dx * dx + dy * dy) / length - 1) * rm + 1;
          bone.a *= s; bone.c *= s;
        }
      }
      boneX = x; boneY = y;
      if (rotate) {
        const a = bone.a, b = bone.b, c = bone.c, dd = bone.d;
        let r;
        if (tangents) r = pos[p - 1];
        else if (spaces[i + 1] === 0) r = pos[p + 2];
        else r = Math.atan2(dy, dx);
        r -= Math.atan2(c, a);
        if (tip) {
          const cos = Math.cos(r), sin = Math.sin(r), length = bone.data.length;
          boneX += (length * (cos * a - sin * c) - dx) * rm;
          boneY += (length * (sin * a + cos * c) - dy) * rm;
        } else r += offsetRotation;
        r = wrapPi(r) * rm;
        const cos = Math.cos(r), sin = Math.sin(r);
        bone.a = cos * a - sin * c; bone.b = cos * b - sin * dd; bone.c = sin * a + cos * c; bone.d = sin * b + cos * dd;
      }
      bone.appliedValid = false;
    }
  }
  computeWorldPositions(path, spacesCount, tangents, percentPosition, percentSpacing) {
    const target = this.target, spaces = this.spaces, out = this.positions;
    out.length = spacesCount * 3 + 2;
    let position = this.position, world;
    const closed = path.closed;
    let verticesLength = path.worldVerticesLength, curveCount = verticesLength / 6, prevCurve = -1;
    if (!path.constantSpeed) {
      const lengths = path.lengths;
      curveCount -= closed ? 1 : 2;
      const pathLength = lengths[curveCount];
      if (percentPosition) position *= pathLength;
      if (percentSpacing) for (let i = 1; i < spacesCount; i++) spaces[i] *= pathLength;
      world = this.world; world.length = 8;
      for (let i = 0, o = 0, curve = 0; i < spacesCount; i++, o += 3) {
        const space = spaces[i];
        position += space;
        let p = position;
        if (closed) { p %= pathLength; if (p < 0) p += pathLength; curve = 0; }
        else if (p < 0) {
          if (prevCurve !== -2) { prevCurve = -2; path.computeWorldVertices(target, 2, 4, world, 0, 2); }
          addBefore(p, world, 0, out, o);
          continue;
        } else if (p > pathLength) {
          if (prevCurve !== -3) { prevCurve = -3; path.computeWorldVertices(target, verticesLength - 6, 4, world, 0, 2); }
          addAfter(p - pathLength, world, 0, out, o);
          continue;
        }
        for (;; curve++) {
          const length = lengths[curve];
          if (p > length) continue;
          if (curve === 0) p /= length;
          else { const prev = lengths[curve - 1]; p = (p - prev) / (length - prev); }
          break;
        }
        if (curve !== prevCurve) {
          prevCurve = curve;
          if (closed && curve === curveCount) {
            path.computeWorldVertices(target, verticesLength - 4, 4, world, 0, 2);
            path.computeWorldVertices(target, 0, 4, world, 4, 2);
          } else path.computeWorldVertices(target, curve * 6 + 2, 8, world, 0, 2);
        }
        addCurve(p, world[0], world[1], world[2], world[3], world[4], world[5], world[6], world[7], out, o, tangents || (i > 0 && space === 0));
      }
      return out;
    }
    // Constant speed: measure the curves on the posed path.
    world = this.world;
    if (closed) {
      verticesLength += 2;
      world.length = verticesLength;
      path.computeWorldVertices(target, 2, verticesLength - 4, world, 0, 2);
      path.computeWorldVertices(target, 0, 2, world, verticesLength - 4, 2);
      world[verticesLength - 2] = world[0];
      world[verticesLength - 1] = world[1];
    } else {
      curveCount--;
      verticesLength -= 4;
      world.length = verticesLength;
      path.computeWorldVertices(target, 2, verticesLength, world, 0, 2);
    }
    const curves = this.curves;
    curves.length = curveCount;
    let pathLength = 0;
    let x1 = world[0], y1 = world[1], cx1 = 0, cy1 = 0, cx2 = 0, cy2 = 0, x2 = 0, y2 = 0;
    let tmpx, tmpy, dddfx, dddfy, ddfx, ddfy, dfx, dfy;
    for (let i = 0, w = 2; i < curveCount; i++, w += 6) {
      cx1 = world[w]; cy1 = world[w + 1]; cx2 = world[w + 2]; cy2 = world[w + 3]; x2 = world[w + 4]; y2 = world[w + 5];
      tmpx = (x1 - cx1 * 2 + cx2) * 0.1875; tmpy = (y1 - cy1 * 2 + cy2) * 0.1875;
      dddfx = ((cx1 - cx2) * 3 - x1 + x2) * 0.09375; dddfy = ((cy1 - cy2) * 3 - y1 + y2) * 0.09375;
      ddfx = tmpx * 2 + dddfx; ddfy = tmpy * 2 + dddfy;
      dfx = (cx1 - x1) * 0.75 + tmpx + dddfx * 0.16666667; dfy = (cy1 - y1) * 0.75 + tmpy + dddfy * 0.16666667;
      pathLength += Math.sqrt(dfx * dfx + dfy * dfy);
      dfx += ddfx; dfy += ddfy; ddfx += dddfx; ddfy += dddfy;
      pathLength += Math.sqrt(dfx * dfx + dfy * dfy);
      dfx += ddfx; dfy += ddfy;
      pathLength += Math.sqrt(dfx * dfx + dfy * dfy);
      dfx += ddfx + dddfx; dfy += ddfy + dddfy;
      pathLength += Math.sqrt(dfx * dfx + dfy * dfy);
      curves[i] = pathLength;
      x1 = x2; y1 = y2;
    }
    if (percentPosition) position *= pathLength;
    else position *= pathLength / path.lengths[curveCount - 1];
    if (percentSpacing) for (let i = 1; i < spacesCount; i++) spaces[i] *= pathLength;
    const segments = this.segments;
    let curveLength = 0;
    for (let i = 0, o = 0, curve = 0, segment = 0; i < spacesCount; i++, o += 3) {
      const space = spaces[i];
      position += space;
      let p = position;
      if (closed) { p %= pathLength; if (p < 0) p += pathLength; curve = 0; }
      else if (p < 0) { addBefore(p, world, 0, out, o); continue; }
      else if (p > pathLength) { addAfter(p - pathLength, world, verticesLength - 4, out, o); continue; }
      for (;; curve++) {
        const length = curves[curve];
        if (p > length) continue;
        if (curve === 0) p /= length;
        else { const prev = curves[curve - 1]; p = (p - prev) / (length - prev); }
        break;
      }
      if (curve !== prevCurve) {
        prevCurve = curve;
        let ii = curve * 6;
        x1 = world[ii]; y1 = world[ii + 1]; cx1 = world[ii + 2]; cy1 = world[ii + 3]; cx2 = world[ii + 4]; cy2 = world[ii + 5]; x2 = world[ii + 6]; y2 = world[ii + 7];
        tmpx = (x1 - cx1 * 2 + cx2) * 0.03; tmpy = (y1 - cy1 * 2 + cy2) * 0.03;
        dddfx = ((cx1 - cx2) * 3 - x1 + x2) * 0.006; dddfy = ((cy1 - cy2) * 3 - y1 + y2) * 0.006;
        ddfx = tmpx * 2 + dddfx; ddfy = tmpy * 2 + dddfy;
        dfx = (cx1 - x1) * 0.3 + tmpx + dddfx * 0.16666667; dfy = (cy1 - y1) * 0.3 + tmpy + dddfy * 0.16666667;
        curveLength = Math.sqrt(dfx * dfx + dfy * dfy);
        segments[0] = curveLength;
        for (ii = 1; ii < 8; ii++) {
          dfx += ddfx; dfy += ddfy; ddfx += dddfx; ddfy += dddfy;
          curveLength += Math.sqrt(dfx * dfx + dfy * dfy);
          segments[ii] = curveLength;
        }
        dfx += ddfx; dfy += ddfy;
        curveLength += Math.sqrt(dfx * dfx + dfy * dfy);
        segments[8] = curveLength;
        dfx += ddfx + dddfx; dfy += ddfy + dddfy;
        curveLength += Math.sqrt(dfx * dfx + dfy * dfy);
        segments[9] = curveLength;
        segment = 0;
      }
      p *= curveLength;
      for (;; segment++) {
        const length = segments[segment];
        if (p > length) continue;
        if (segment === 0) p /= length;
        else { const prev = segments[segment - 1]; p = segment + (p - prev) / (length - prev); }
        break;
      }
      addCurve(p * 0.1, x1, y1, cx1, cy1, cx2, cy2, x2, y2, out, o, tangents || (i > 0 && space === 0));
    }
    return out;
  }
}

function addBefore(p, temp, i, out, o) {
  const x1 = temp[i], y1 = temp[i + 1], r = Math.atan2(temp[i + 3] - y1, temp[i + 2] - x1);
  out[o] = x1 + p * Math.cos(r); out[o + 1] = y1 + p * Math.sin(r); out[o + 2] = r;
}
function addAfter(p, temp, i, out, o) {
  const x1 = temp[i + 2], y1 = temp[i + 3], r = Math.atan2(y1 - temp[i + 1], x1 - temp[i]);
  out[o] = x1 + p * Math.cos(r); out[o + 1] = y1 + p * Math.sin(r); out[o + 2] = r;
}
function addCurve(p, x1, y1, cx1, cy1, cx2, cy2, x2, y2, out, o, tangents) {
  if (p === 0 || isNaN(p)) { out[o] = x1; out[o + 1] = y1; out[o + 2] = Math.atan2(cy1 - y1, cx1 - x1); return; }
  const tt = p * p, ttt = tt * p, u = 1 - p, uu = u * u, uuu = uu * u;
  const ut = u * p, ut3 = ut * 3, uut3 = u * ut3, utt3 = ut3 * p;
  const x = x1 * uuu + cx1 * uut3 + cx2 * utt3 + x2 * ttt, y = y1 * uuu + cy1 * uut3 + cy2 * utt3 + y2 * ttt;
  out[o] = x; out[o + 1] = y;
  if (tangents) {
    if (p < 0.001) out[o + 2] = Math.atan2(cy1 - y1, cx1 - x1);
    else out[o + 2] = Math.atan2(y - (y1 * uu + cy1 * ut * 2 + cy2 * tt), x - (x1 * uu + cx1 * ut * 2 + cx2 * tt));
  }
}

class Skeleton {
  constructor(data) {
    this.data = data;
    this.x = 0; this.y = 0; this.scaleX = 1; this.scaleY = 1;
    this.color = new Color();
    this.bones = [];
    for (const bd of data.bones) {
      const parent = bd.parent ? this.bones[bd.parent.index] : null;
      const b = new Bone(bd, this, parent);
      if (parent) parent.children.push(b);
      this.bones.push(b);
    }
    this.slots = data.slots.map(sd => new Slot(sd, this.bones[sd.boneData.index]));
    this.drawOrder = this.slots.slice();
    this.ikConstraints = data.ikConstraints.map(c => new IkConstraint(c, this));
    this.transformConstraints = data.transformConstraints.map(c => new TransformConstraint(c, this));
    this.pathConstraints = data.pathConstraints.map(c => new PathConstraint(c, this));
    this.skin = null;
    this.updateCache();
    for (const s of this.slots) s.setToSetupPose();   // now that the slots can look attachments up
  }

  // The order bones and constraints update in: each constraint after the bones it reads, and the
  // bones it moves (and their children) after it.
  updateCache() {
    const cache = this._cache = [], reset = this._reset = [];
    for (const b of this.bones) { b.sorted = b.data.skinRequired; b.active = !b.sorted; }
    if (this.skin) for (const bd of this.skin.bones) {
      let b = this.bones[bd.index];
      do { b.sorted = false; b.active = true; b = b.parent; } while (b);
    }
    const sortBone = b => {
      if (b.sorted) return;
      if (b.parent) sortBone(b.parent);
      b.sorted = true;
      cache.push(b);
    };
    const sortReset = bones => {
      for (const b of bones) {
        if (!b.active) continue;
        if (b.sorted) sortReset(b.children);
        b.sorted = false;
      }
    };
    const inSkin = d => !d.skinRequired || (this.skin && this.skin.constraints.includes(d));
    const all = [
      ...this.ikConstraints.map(c => ['ik', c]),
      ...this.transformConstraints.map(c => ['transform', c]),
      ...this.pathConstraints.map(c => ['path', c]),
    ].sort((x, y) => x[1].data.order - y[1].data.order);
    for (const [kind, c] of all) {
      if (kind === 'ik') {
        c.active = c.target.active && inSkin(c.data);
        if (!c.active) continue;
        sortBone(c.target);
        const parent = c.bones[0];
        sortBone(parent);
        if (c.bones.length > 1) {
          const child = c.bones[c.bones.length - 1];
          if (!cache.includes(child)) reset.push(child);
        }
        cache.push(c);
        sortReset(parent.children);
        c.bones[c.bones.length - 1].sorted = true;
      } else if (kind === 'transform') {
        c.active = c.target.active && inSkin(c.data);
        if (!c.active) continue;
        sortBone(c.target);
        if (c.data.local) {
          for (const b of c.bones) {
            sortBone(b.parent);
            if (!cache.includes(b)) reset.push(b);
          }
        } else for (const b of c.bones) sortBone(b);
        cache.push(c);
        for (const b of c.bones) sortReset(b.children);
        for (const b of c.bones) b.sorted = true;
      } else {
        c.active = c.target.bone.active && inSkin(c.data);
        if (!c.active) continue;
        const slotIndex = c.target.data.index, slotBone = c.target.bone;
        const sortPathAtt = a => {
          if (!(a instanceof PathAttachment)) return;
          if (!a.bones) { sortBone(slotBone); return; }
          const pb = a.bones;
          for (let i = 0; i < pb.length;) {
            let n = pb[i++];
            n += i;
            while (i < n) sortBone(this.bones[pb[i++]]);
          }
        };
        const sortSkin = skin => { const map = skin && skin.attachments[slotIndex]; if (map) for (const k in map) sortPathAtt(map[k]); };
        sortSkin(this.skin);
        if (this.data.defaultSkin && this.data.defaultSkin !== this.skin) sortSkin(this.data.defaultSkin);
        sortPathAtt(c.target.attachment);
        for (const b of c.bones) sortBone(b);
        cache.push(c);
        for (const b of c.bones) sortReset(b.children);
        for (const b of c.bones) b.sorted = true;
      }
    }
    for (const b of this.bones) sortBone(b);
  }

  updateWorldTransform() {
    for (const b of this._reset) {
      b.ax = b.x; b.ay = b.y; b.arotation = b.rotation; b.ascaleX = b.scaleX; b.ascaleY = b.scaleY; b.ashearX = b.shearX; b.ashearY = b.shearY;
      b.appliedValid = true;
    }
    for (const u of this._cache) u.update();
  }

  setToSetupPose() { this.setBonesToSetupPose(); this.setSlotsToSetupPose(); }
  setBonesToSetupPose() {
    for (const b of this.bones) b.setToSetupPose();
    for (const c of this.ikConstraints) c.setToSetupPose();
    for (const c of this.transformConstraints) c.setToSetupPose();
    for (const c of this.pathConstraints) c.setToSetupPose();
  }
  setSlotsToSetupPose() {
    for (let i = 0; i < this.slots.length; i++) this.drawOrder[i] = this.slots[i];
    for (const s of this.slots) s.setToSetupPose();
  }

  getRootBone() { return this.bones[0] || null; }
  findBone(n) { return this.bones.find(b => b.data.name === n) || null; }
  findSlot(n) { return this.slots.find(s => s.data.name === n) || null; }
  setSkinByName(n) {
    const s = this.data.findSkin(n);
    if (!s) throw new Error('Skin not found: ' + n);
    this.setSkin(s);
  }
  setSkin(skin) {
    if (skin === this.skin) return;
    if (skin) {
      if (this.skin) skin.attachAll(this, this.skin);
      else this.slots.forEach((slot, i) => {
        const n = slot.data.attachmentName;
        if (!n) return;
        const a = skin.getAttachment(i, n);
        if (a) slot.setAttachment(a);
      });
    }
    this.skin = skin;
    this.updateCache();
  }
  getAttachment(slotIndex, name) {
    if (this.skin) { const a = this.skin.getAttachment(slotIndex, name); if (a) return a; }
    return this.data.defaultSkin ? this.data.defaultSkin.getAttachment(slotIndex, name) : null;
  }
  getAttachmentByName(slotName, name) { const s = this.data.findSlot(slotName); return s ? this.getAttachment(s.index, name) : null; }

  // Axis-aligned bounds of the visible region and mesh attachments.
  getBounds() {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const tmp = [];
    for (const slot of this.drawOrder) {
      if (!slot.bone.active) continue;
      const a = slot.attachment;
      let n = 0;
      if (a instanceof RegionAttachment) { n = 8; tmp.length = 8; a.computeWorldVertices(slot.bone, tmp, 0, 2); }
      else if (a instanceof MeshAttachment) { n = a.worldVerticesLength; tmp.length = n; a.computeWorldVertices(slot, 0, n, tmp, 0, 2); }
      for (let i = 0; i < n; i += 2) {
        const x = tmp[i], y = tmp[i + 1];
        if (x < x0) x0 = x; if (y < y0) y0 = y; if (x > x1) x1 = x; if (y > y1) y1 = y;
      }
    }
    if (x0 === Infinity) return { x: 0, y: 0, width: 0, height: 0 };
    return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
  }
}
Object.assign(TK, { Skeleton, Bone, Slot, IkConstraint, TransformConstraint, PathConstraint });

// ---------------------------------------------------------------- Animation state (tracks and mixing)
//
// Each frame the skeleton goes back to its setup pose and every track is applied on top, lowest
// first. A track entry that replaces another crossfades from it over mixDuration: the old entry is
// applied in full, then the new one at the mix weight. Attachments and draw order switch at once.

class TrackEntry {
  constructor(index, animation, loop) {
    this.trackIndex = index; this.animation = animation; this.loop = loop;
    this.trackTime = 0; this.timeScale = 1; this.alpha = 1; this.delay = 0;
    this.mixTime = 0; this.mixDuration = 0; this.mixingFrom = null; this.next = null;
    this.listener = null; this.applied = false; this.lastTime = -1;
    this.animationStart = 0; this.animationEnd = animation.duration;
  }
  getAnimationTime() {
    const d = this.animationEnd - this.animationStart;
    if (this.loop) return d === 0 ? this.animationStart : this.animationStart + this.trackTime % d;
    return Math.min(this.trackTime + this.animationStart, this.animationEnd);
  }
  isComplete() { return this.trackTime >= this.animationEnd - this.animationStart; }
}

class AnimationState {
  constructor(skeletonData, defaultMix = 0) {
    this.data = skeletonData; this.defaultMix = defaultMix;
    this.tracks = []; this.timeScale = 1; this.events = [];
  }
  getCurrent(i) { return this.tracks[i] || null; }
  animationByName(name) {
    const a = this.data.findAnimation(name);
    if (!a) throw new Error('Animation not found: ' + name);
    return a;
  }
  setAnimation(i, name, loop) { return this.setAnimationWith(i, this.animationByName(name), loop); }
  setAnimationWith(i, animation, loop) {
    const e = new TrackEntry(i, animation, loop), cur = this.tracks[i];
    if (cur) {
      // An entry that never got applied is dropped without a crossfade from it.
      const from = cur.applied ? cur : cur.mixingFrom;
      if (from) { e.mixingFrom = from; e.mixDuration = this.defaultMix; from.next = null; }
    }
    this.setCurrent(i, e);
    return e;
  }
  addAnimation(i, name, loop, delay = 0) { return this.addAnimationWith(i, this.animationByName(name), loop, delay); }
  addAnimationWith(i, animation, loop, delay = 0) {
    let last = this.tracks[i];
    if (!last) return this.setAnimationWith(i, animation, loop);
    while (last.next) last = last.next;
    const e = new TrackEntry(i, animation, loop);
    e.mixDuration = this.defaultMix;
    if (delay <= 0) {
      // Start when the previous entry finishes (its current loop, if it loops), minus the mix.
      const d = last.animationEnd - last.animationStart;
      if (d !== 0) {
        delay += last.loop ? d * (1 + Math.floor(last.trackTime / d)) : Math.max(d, last.trackTime);
        delay -= e.mixDuration;
      } else delay = last.trackTime;
    }
    e.delay = Math.max(0, delay);
    last.next = e;
    return e;
  }
  setCurrent(i, e) {
    while (this.tracks.length <= i) this.tracks.push(null);
    this.tracks[i] = e;
    if (e.listener && e.listener.start) e.listener.start(e);
  }
  clearTrack(i) { if (i < this.tracks.length) this.tracks[i] = null; }
  clearTracks() { this.tracks.length = 0; }

  update(delta) {
    delta *= this.timeScale;
    for (let i = 0; i < this.tracks.length; i++) {
      let e = this.tracks[i];
      if (!e) continue;
      const d = delta * e.timeScale;
      e.trackTime += d;
      for (let f = e.mixingFrom; f; f = f.mixingFrom) f.trackTime += delta * f.timeScale;
      e.mixTime += delta;
      // Queued entry: becomes current once the delay has passed.
      const n = e.next;
      if (n && e.trackTime >= n.delay) {
        n.trackTime = e.trackTime - n.delay;
        n.mixingFrom = e;
        n.mixTime = 0;
        e.next = null;
        this.setCurrent(i, n);
        e = n;
      }
      // Drop finished crossfades.
      if (e.mixingFrom && (e.mixDuration <= 0 || e.mixTime >= e.mixDuration)) e.mixingFrom = null;
    }
  }

  apply(skeleton) {
    skeleton.setBonesToSetupPose();
    for (let i = 0; i < skeleton.slots.length; i++) skeleton.drawOrder[i] = skeleton.slots[i];
    for (const s of skeleton.slots) {
      s.color.copy(s.data.color);
      if (s.darkColor) s.darkColor.copy(s.data.darkColor);
      s.deform.length = 0;
      s.setToSetupAttachment();
    }
    this.events.length = 0;
    for (const e of this.tracks) if (e) this.applyEntry(skeleton, e, 1, true);
  }
  applyEntry(skeleton, e, alpha, isCurrent) {
    if (e.mixingFrom) {
      this.applyEntry(skeleton, e.mixingFrom, alpha, false);
      alpha *= e.mixDuration > 0 ? Math.min(1, e.mixTime / e.mixDuration) : 1;
    }
    const time = e.getAnimationTime();
    for (const t of e.animation.timelines) {
      if (!isCurrent && (t instanceof AttachmentTimeline || t instanceof DrawOrderTimeline)) continue;
      t.apply(skeleton, e.lastTime, time, isCurrent ? this.events : null, alpha * e.alpha, MixBlend.replace, MixDirection.mixIn);
    }
    e.lastTime = time;
    e.applied = true;
  }
}
TK.AnimationState = AnimationState;
TK.TrackEntry = TrackEntry;

// ---------------------------------------------------------------- Clipping

// Triangulate a simple polygon (x, y pairs) by ear clipping; returns index triples.
function triangulate(poly) {
  const n = poly.length / 2, idx = [];
  for (let i = 0; i < n; i++) idx.push(i);
  let area = 0;
  for (let i = 0, j = n - 1; i < n; j = i++) area += poly[j * 2] * poly[i * 2 + 1] - poly[i * 2] * poly[j * 2 + 1];
  if (area < 0) idx.reverse();   // make it counterclockwise
  const out = [];
  const cross = (a, b, c) => (poly[b * 2] - poly[a * 2]) * (poly[c * 2 + 1] - poly[a * 2 + 1]) - (poly[b * 2 + 1] - poly[a * 2 + 1]) * (poly[c * 2] - poly[a * 2]);
  const inside = (p, a, b, c) => cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0;
  let guard = 0;
  while (idx.length > 3 && guard++ < 10000) {
    let cut = false;
    for (let i = 0; i < idx.length; i++) {
      const a = idx[(i + idx.length - 1) % idx.length], b = idx[i], c = idx[(i + 1) % idx.length];
      if (cross(a, b, c) <= 0) continue;   // reflex
      let ear = true;
      for (const p of idx) if (p !== a && p !== b && p !== c && inside(p, a, b, c)) { ear = false; break; }
      if (!ear) continue;
      out.push(a, b, c);
      idx.splice(i, 1);
      cut = true;
      break;
    }
    if (!cut) break;   // degenerate polygon: give up on the rest
  }
  if (idx.length === 3) out.push(idx[0], idx[1], idx[2]);
  return out;
}

class Clipper {
  constructor() { this.slot = null; this.parts = null; }
  isClipping() { return !!this.parts; }
  start(slot, clip) {
    if (this.parts) return;
    const n = clip.worldVerticesLength;
    if (n < 6) return;
    const v = new Float32Array(n);
    clip.computeWorldVertices(slot, 0, n, v, 0, 2);
    const tris = triangulate(v);
    // Each convex part is a counterclockwise triangle.
    this.parts = [];
    for (let i = 0; i < tris.length; i += 3) {
      const t = [tris[i], tris[i + 1], tris[i + 2]].map(k => [v[k * 2], v[k * 2 + 1]]);
      this.parts.push(t);
    }
    this.endSlot = clip.endSlot;
  }
  endWithSlot(slot) { if (this.parts && this.endSlot === slot.data) this.end(); }
  end() { this.parts = null; this.endSlot = null; }
  // Clip triangles (world xy and uv per vertex) against every part; returns new vertex and index arrays.
  clip(verts, uvs, tris) {
    const ov = [], ou = [], oi = [];
    for (let t = 0; t < tris.length; t += 3) {
      const i0 = tris[t], i1 = tris[t + 1], i2 = tris[t + 2];
      const x0 = verts[i0 * 2], y0 = verts[i0 * 2 + 1], x1 = verts[i1 * 2], y1 = verts[i1 * 2 + 1], x2 = verts[i2 * 2], y2 = verts[i2 * 2 + 1];
      const det = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2);
      if (Math.abs(det) < 1e-12) continue;
      for (const part of this.parts) {
        let poly = [[x0, y0], [x1, y1], [x2, y2]];
        for (let e = 0; e < 3 && poly.length; e++) {
          const [ax, ay] = part[e], [bx, by] = part[(e + 1) % 3];
          const side = (p) => (bx - ax) * (p[1] - ay) - (by - ay) * (p[0] - ax);   // >= 0: inside (left of the edge)
          const next = [];
          for (let k = 0; k < poly.length; k++) {
            const p = poly[k], q = poly[(k + 1) % poly.length], sp = side(p), sq = side(q);
            if (sp >= 0) next.push(p);
            if ((sp >= 0) !== (sq >= 0)) {
              const s = sp / (sp - sq);
              next.push([p[0] + (q[0] - p[0]) * s, p[1] + (q[1] - p[1]) * s]);
            }
          }
          poly = next;
        }
        if (poly.length < 3) continue;
        const base = ov.length / 2;
        for (const [px, py] of poly) {
          // Barycentric weights in the source triangle give the UV.
          const w0 = ((y1 - y2) * (px - x2) + (x2 - x1) * (py - y2)) / det;
          const w1 = ((y2 - y0) * (px - x2) + (x0 - x2) * (py - y2)) / det;
          const w2 = 1 - w0 - w1;
          ov.push(px, py);
          ou.push(uvs[i0 * 2] * w0 + uvs[i1 * 2] * w1 + uvs[i2 * 2] * w2, uvs[i0 * 2 + 1] * w0 + uvs[i1 * 2 + 1] * w1 + uvs[i2 * 2 + 1] * w2);
        }
        for (let k = 1; k < poly.length - 1; k++) oi.push(base, base + k, base + k + 1);
      }
    }
    return { verts: ov, uvs: ou, tris: oi };
  }
}

// ---------------------------------------------------------------- WebGL renderer

const VS = `
attribute vec2 a_pos; attribute vec2 a_uv; attribute vec4 a_light; attribute vec4 a_dark;
uniform mat3 u_proj;
varying vec2 v_uv; varying vec4 v_light; varying vec4 v_dark;
void main() { v_uv = a_uv; v_light = a_light; v_dark = a_dark; gl_Position = vec4((u_proj * vec3(a_pos, 1.0)).xy, 0.0, 1.0); }`;
// Two-colour tint on premultiplied textures: the light colour multiplies, the dark colour fills where the texture is dark.
const FS = `
precision mediump float;
varying vec2 v_uv; varying vec4 v_light; varying vec4 v_dark;
uniform sampler2D u_tex;
void main() {
  vec4 t = texture2D(u_tex, v_uv);
  gl_FragColor.a = t.a * v_light.a;
  gl_FragColor.rgb = ((t.a - 1.0) * v_dark.a + 1.0 - t.rgb) * v_dark.rgb + t.rgb * v_light.rgb;
}`;

const QUAD = new Uint16Array([0, 1, 2, 2, 3, 0]);
const FLOATS = 12;   // x y u v | light rgba | dark rgba

class Renderer {
  constructor(gl) {
    this.gl = gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const p = this.program = gl.createProgram();
    gl.attachShader(p, sh(gl.VERTEX_SHADER, VS)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
    this.loc = {
      pos: gl.getAttribLocation(p, 'a_pos'), uv: gl.getAttribLocation(p, 'a_uv'),
      light: gl.getAttribLocation(p, 'a_light'), dark: gl.getAttribLocation(p, 'a_dark'),
      proj: gl.getUniformLocation(p, 'u_proj'), tex: gl.getUniformLocation(p, 'u_tex'),
    };
    this.maxVerts = 10920;
    this.vbuf = gl.createBuffer(); this.ibuf = gl.createBuffer();
    this.verts = new Float32Array(this.maxVerts * FLOATS);
    this.idx = new Uint16Array(this.maxVerts * 3);
    this.nv = 0; this.ni = 0; this.texture = null; this.blend = -1;
    this.clipper = new Clipper();
    this.world = new Float32Array(1024);
  }
  begin(proj) {
    const gl = this.gl, l = this.loc;
    gl.useProgram(this.program);
    gl.uniformMatrix3fv(l.proj, false, proj);
    gl.uniform1i(l.tex, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbuf);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibuf);
    const st = FLOATS * 4;
    gl.enableVertexAttribArray(l.pos); gl.vertexAttribPointer(l.pos, 2, gl.FLOAT, false, st, 0);
    gl.enableVertexAttribArray(l.uv); gl.vertexAttribPointer(l.uv, 2, gl.FLOAT, false, st, 8);
    gl.enableVertexAttribArray(l.light); gl.vertexAttribPointer(l.light, 4, gl.FLOAT, false, st, 16);
    gl.enableVertexAttribArray(l.dark); gl.vertexAttribPointer(l.dark, 4, gl.FLOAT, false, st, 32);
    gl.enable(gl.BLEND);
    this.blend = -1; this.texture = null;
  }
  setState(texture, blend) {
    if (texture === this.texture && blend === this.blend) return;
    this.flush();
    const gl = this.gl;
    if (texture !== this.texture) { gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texture); this.texture = texture; }
    if (blend !== this.blend) {
      this.blend = blend;
      // Premultiplied alpha.
      switch (blend) {
        case BlendMode.additive: gl.blendFunc(gl.ONE, gl.ONE); break;
        case BlendMode.multiply: gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA); break;
        case BlendMode.screen: gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR); break;
        default: gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      }
    }
  }
  flush() {
    if (!this.ni) return;
    const gl = this.gl;
    gl.bufferData(gl.ARRAY_BUFFER, this.verts.subarray(0, this.nv * FLOATS), gl.DYNAMIC_DRAW);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, this.idx.subarray(0, this.ni), gl.DYNAMIC_DRAW);
    gl.drawElements(gl.TRIANGLES, this.ni, gl.UNSIGNED_SHORT, 0);
    this.nv = 0; this.ni = 0;
  }
  // Positions: x, y pairs (vertex count n); uvs: u, v pairs; tris: indices.
  push(pos, uvs, n, tris, nt, light, dark) {
    if (n > this.maxVerts) return;
    if (this.nv + n > this.maxVerts || this.ni + nt > this.idx.length) this.flush();
    const v = this.verts, base = this.nv;
    let o = base * FLOATS;
    for (let i = 0; i < n; i++) {
      v[o++] = pos[i * 2]; v[o++] = pos[i * 2 + 1]; v[o++] = uvs[i * 2]; v[o++] = uvs[i * 2 + 1];
      v[o++] = light[0]; v[o++] = light[1]; v[o++] = light[2]; v[o++] = light[3];
      v[o++] = dark[0]; v[o++] = dark[1]; v[o++] = dark[2]; v[o++] = dark[3];
    }
    for (let i = 0; i < nt; i++) this.idx[this.ni++] = base + tris[i];
    this.nv += n;
  }
  // A textured quad: the four corners, counterclockwise from the bottom left.
  quad(texture, corners) {
    this.setState(texture, BlendMode.normal);
    this.push(corners, [0, 1, 1, 1, 1, 0, 0, 0], 4, QUAD, 6, [1, 1, 1, 1], [0, 0, 0, 1]);
  }
  draw(skeleton) {
    const clipper = this.clipper, sc = skeleton.color, light = [0, 0, 0, 0], dark = [0, 0, 0, 1];
    for (const slot of skeleton.drawOrder) {
      if (!slot.bone.active) { clipper.endWithSlot(slot); continue; }
      const a = slot.attachment;
      let n = 0, uvs, tris, color, texture;
      if (a instanceof RegionAttachment) {
        if (!a.region) { clipper.endWithSlot(slot); continue; }
        n = 4;
        a.computeWorldVertices(slot.bone, this.world, 0, 2);
        uvs = a.uvs; tris = QUAD; color = a.color; texture = a.region.page.texture;
      } else if (a instanceof MeshAttachment) {
        if (!a.region) { clipper.endWithSlot(slot); continue; }
        n = a.worldVerticesLength >> 1;
        if (this.world.length < n * 2) this.world = new Float32Array(n * 2);
        a.computeWorldVertices(slot, 0, a.worldVerticesLength, this.world, 0, 2);
        uvs = a.uvs; tris = a.triangles; color = a.color; texture = a.region.page.texture;
      } else if (a instanceof ClippingAttachment) {
        clipper.start(slot, a);
        continue;
      } else { clipper.endWithSlot(slot); continue; }

      const sl = slot.color, al = sc.a * sl.a * color.a;
      if (al > 0 && texture) {
        light[0] = sc.r * sl.r * color.r * al; light[1] = sc.g * sl.g * color.g * al; light[2] = sc.b * sl.b * color.b * al; light[3] = al;
        if (slot.darkColor) { dark[0] = slot.darkColor.r * al; dark[1] = slot.darkColor.g * al; dark[2] = slot.darkColor.b * al; }
        else { dark[0] = dark[1] = dark[2] = 0; }
        dark[3] = 1;
        this.setState(texture, slot.data.blendMode);
        if (clipper.isClipping()) {
          const c = clipper.clip(this.world, uvs, tris);
          if (c.tris.length) this.push(c.verts, c.uvs, c.verts.length / 2, c.tris, c.tris.length, light, dark);
        } else this.push(this.world, uvs, n, tris, tris.length, light, dark);
      }
      clipper.endWithSlot(slot);
    }
    clipper.end();
    this.flush();
  }
}
TK.Renderer = Renderer;

// Upload an image as a premultiplied, mipmapped texture.
// The image itself, or a copy shrunk to scale on a 2D canvas (each halving averages 2x2 pixels).
function scaled(img, scale) {
  if (!(scale < 1)) return img;
  const cv = document.createElement('canvas');
  cv.width = Math.max(1, Math.round(img.width * scale)); cv.height = Math.max(1, Math.round(img.height * scale));
  const ctx = cv.getContext('2d');
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, cv.width, cv.height);
  return cv;
}

function makeTexture(gl, image) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);   // the atlas UVs assume an unflipped texture; set it explicitly so a flip left on by another drawer (tkfx) never scrambles this one
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  const pot = v => (v & (v - 1)) === 0;
  const mip = (typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext) || (pot(image.width) && pot(image.height));
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  if (mip) gl.generateMipmap(gl.TEXTURE_2D);
  return t;
}

// ---------------------------------------------------------------- Player
//
// new TK.Player(container, config) plays skeletons in a canvas filling the container.
// config: backgroundColor ('rrggbbaa'), defaultMix, fitHeight, viewport.pad{Left,Right,Top,Bottom} ('3%'),
//         and optionally a model to show right away: skelUrl | jsonUrl, atlasUrl, pageQuery (appended to the
//         atlas page URLs), with success(player) and error(player, message).
// config.textureScale (default 1): textures go to the GPU at this fraction of their size, shrunk in the
// browser as they load (0.5 takes a quarter of the GPU memory); setTextureScale() changes it later.
// Several models can live in one player: prepare(model) loads one (atlas, textures, skeleton data) without
// showing it, and show(model) swaps it in once it is ready, keeping the current one on screen until then.
// drop(model) frees one that is not on screen. A model may also have quads [{url, x, y, width, height,
// degrees, front}], pictures centred on x, y and drawn in this order behind the skeleton (or in front of it),
// and place [x, y, degrees], which moves and turns the skeleton but not the quads or the camera.
// The page may set: userView {zoom, x, y} (on top of the fitted view) and fitBox {x, y, width, height}
// (fit this world box instead of the animation's bounds). It reads lastCamera {zoom, x, y}
// (zoom = world units per CSS pixel) and currentViewport (the animation's bounds).

class Player {
  constructor(container, config) {
    if (typeof container === 'string') container = document.getElementById(container);
    this.container = container; this.config = config;
    this.skeleton = null; this.animationState = null; this.loaded = false;
    this.currentViewport = null; this.fitBox = null; this.userView = null; this.lastCamera = null;
    this.stopped = false; this.last = 0;
    this.models = new Map();   // atlas URL -> Promise of { atlas, data, gen }
    this.showing = null;       // the latest show() call; an older one that finishes later is dropped
    this.shown = null;         // the model on screen
    this.extras = [];          // extra actors drawn over the main one (VN sprites in other slots): {skeleton, animationState, model, x, y, scale, flip, alpha, visible}
    this.gen = 0;              // GL context generation: textures made in an older one are gone
    this.contextLost = false;
    this.textureScale = config.textureScale || 1;
    this.newCanvas();
    if (config.atlasUrl) {
      this.show(config).then(shown => {
        if (shown && config.success) config.success(this);
      }).catch(err => {
        console.error(err);
        if (config.error) config.error(this, String(err && err.message || err));
      });
    }
    const frame = now => {
      if (this.stopped) return;
      requestAnimationFrame(frame);
      this.drawFrame(now);
    };
    requestAnimationFrame(frame);
  }
  // A canvas with a GL context. The browser may drop the context (GPU memory pressure, a GPU reset, a
  // phone app switch): drawing pauses, the preloaded models are dropped (their textures went with the
  // context), and once the browser restores it, or after 2 s on a new canvas if it doesn't, the model on
  // screen gets its textures again. config.contextLost(player) / contextRestored(player) let the page react.
  newCanvas() {
    const old = this.canvas;
    const cv = this.canvas = document.createElement('canvas');
    cv.style.cssText = 'width:100%;height:100%;display:block';
    if (old && old.parentNode) old.replaceWith(cv); else this.container.appendChild(cv);
    const opts = { alpha: !!this.config.alpha, premultipliedAlpha: true, antialias: true };
    this.gl = cv.getContext('webgl2', opts) || cv.getContext('webgl', opts);
    this.gen++;
    this.renderer = this.gl && !this.gl.isContextLost() ? new Renderer(this.gl) : null;
    cv.addEventListener('webglcontextlost', e => {
      e.preventDefault();   // without this the browser never restores the context
      if (this.stopped || cv !== this.canvas) return;
      this.contextLost = true;
      this.renderer = null;
      for (const key of [...this.models.keys()]) if (!this.shown || key !== this.shown.key) this.models.delete(key);
      clearTimeout(this.restoreTimer);
      this.restoreTimer = setTimeout(() => { if (this.contextLost && !this.stopped) this.restore(true); }, 2000);
      if (this.config.contextLost) this.config.contextLost(this);
    });
    cv.addEventListener('webglcontextrestored', () => {
      if (!this.stopped && cv === this.canvas) this.restore(false);
    });
  }

  async restore(replaceCanvas) {
    clearTimeout(this.restoreTimer);
    if (replaceCanvas) this.newCanvas();
    else { this.gen++; this.renderer = new Renderer(this.gl); }
    if (this.gl.isContextLost()) return;   // still lost: wait for the next restore event
    this.contextLost = false;
    try {
      if (this.shown) await this.upload(this.shown);
    } catch (e) { console.error(e); }
    if (this.config.contextRestored && !this.stopped) this.config.contextRestored(this);
  }

  // (Re)make a model's textures in the current context, from its page images (the HTTP cache has them).
  async upload(model) {
    const gen = this.gen, gl = this.gl;
    await Promise.all(model.atlas.pages.map(p => new Promise((resolve, reject) => {
      const img = new Image();
      img.crossOrigin = 'anonymous';   // textures may come from another origin (the asset server); WebGL needs CORS
      img.onload = () => {
        if (!p.width) { p.width = img.width; p.height = img.height; }   // UVs use the atlas size, whatever the texture's
        if (this.gen === gen) {
          if (p.texture && gl.isTexture(p.texture)) gl.deleteTexture(p.texture);
          p.texture = makeTexture(gl, scaled(img, this.textureScale));
        }
        resolve();
      };
      img.onerror = () => reject(new Error('Could not load ' + p.url));
      img.src = p.url;
    })));
    model.gen = this.gen === gen && !gl.isContextLost() ? gen : -1;   // -1: lost meanwhile, upload again when shown
  }

  // Load a model into this player's GL context without showing it. Cached, so it loads once.
  prepare(m) {
    const key = m.atlasUrl;
    if (!this.models.has(key)) {
      const loading = this.loadModel(m);
      loading.then(m => { loading.model = m; }, () => { if (this.models.get(key) === loading) this.models.delete(key); });   // a failed load may be retried
      this.models.set(key, loading);
    }
    return this.models.get(key);
  }

  // Change the texture size: the model on screen is made again at the new size; the others are dropped
  // (the page preloads them again if it wants them).
  async setTextureScale(scale) {
    if (scale === this.textureScale) return;
    this.textureScale = scale;
    this.dropOthers();
    if (this.shown && !this.contextLost) await this.upload(this.shown);
  }

  // Free every loaded model but the one on screen (its textures and its cache entry).
  dropOthers() {
    for (const loading of [...this.models.values()]) {
      if (loading.model) this.drop(loading.model);
    }
  }
  drop(m) {
    const loading = this.models.get(m.key || m.atlasUrl), model = loading && loading.model;
    if (!model || model === this.shown) return;
    if (model.gen === this.gen && this.gl) for (const p of model.atlas.pages) if (p.texture) this.gl.deleteTexture(p.texture);
    this.models.delete(model.key);
  }
  // Forget the kept skeletons of resumable models (the scene-resume state), keeping their loaded textures. The page
  // calls this when a resume must not carry over - e.g. entering a room - so the next show() of a scene starts fresh.
  clearSkeletons() {
    for (const loading of this.models.values()) {
      const model = loading.model;
      if (model) { model.skeleton = null; model.animationState = null; model.viewport = null; }   // the live this.skeleton still renders; only the cache is forgotten
    }
  }

  // Show a model: load it if needed, then swap it in with a fresh skeleton and animation state. The page
  // sets an animation right after (until then nothing is drawn). Resolves true when this model is now
  // shown, false when a later show() (or stopRendering) superseded it.
  async show(m) {
    const token = this.showing = {};
    const model = await this.prepare(m);
    if (this.showing !== token || this.stopped) return false;
    if (model.gen !== this.gen && !this.contextLost) {   // its textures are from a lost context
      await this.upload(model);
      if (this.showing !== token || this.stopped) return false;
    }
    this.shown = model;
    this.atlas = model.atlas;
    // A resumable model (a CG scene, flagged on its descriptor) keeps its skeleton and animation state while loaded, so
    // re-showing it (e.g. after a VN interlude) carries over everything the script built on it - layers, face/skin,
    // animation progress - instead of starting from the setup pose. `reused` tells the page this show kept the old
    // skeleton, so it can skip re-initialising; the page calls clearSkeletons() (at room start) to force a fresh one.
    // Everything else (VN actors, the outfit viewer) always gets a fresh skeleton, as before.
    this.reused = !!(m.resumable && model.skeleton);
    if (this.reused) {
      this.skeleton = model.skeleton;
      this.animationState = model.animationState;
    } else {
      this.skeleton = new Skeleton(model.data);
      this.skeleton.setToSetupPose();   // no skin yet: attachments come from the default skin until the page picks one
      this.animationState = new AnimationState(model.data, this.config.defaultMix || 0);
      if (m.resumable) { model.skeleton = this.skeleton; model.animationState = this.animationState; }   // cache for a later resume
    }
    // A fresh model measures its viewport on the first setAnimation; a resumed one restores the cached one so it draws
    // right away (drawFrame needs a truthy currentViewport, but uses fitBox for the actual framing).
    this.currentViewport = this.reused ? (model.viewport || null) : null;
    this.loaded = true;
    return true;
  }

  // Build an extra actor (its own skeleton + animation state) to draw over the main model, e.g. a second VN
  // sprite in another slot. The page positions it (x, y in world units, scale, flip) and fades it (alpha), adds
  // it to player.extras, and drives its animationState/skin/face. Returns null if a newer show() superseded this.
  async makeActor(m) {
    const model = await this.prepare(m);
    if (this.stopped) return null;
    if (model.gen !== this.gen && !this.contextLost) await this.upload(model);
    const skeleton = new Skeleton(model.data);
    skeleton.setToSetupPose();
    const animationState = new AnimationState(model.data, this.config.defaultMix || 0);
    return { model, skeleton, animationState, x: 0, y: 0, scale: 1, flip: false, alpha: 1, visible: true };
  }

  async loadModel(c) {
    const gl = this.gl;
    if (!gl) throw new Error('WebGL is not available');
    const get = async (url, kind) => {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${url}: ${r.status}`);
      return kind === 'bytes' ? new Uint8Array(await r.arrayBuffer()) : r.text();
    };
    const atlas = new Atlas(await get(c.atlasUrl, 'text'));
    const dir = c.atlasUrl.split('?')[0].slice(0, c.atlasUrl.split('?')[0].lastIndexOf('/') + 1);
    for (const p of atlas.pages) p.url = dir + p.name + (c.pageQuery || '');
    const quads = (c.quads || []).map(q => {
      const page = new AtlasPage(q.url), r = (q.degrees || 0) * Math.PI / 180, cos = Math.cos(r), sin = Math.sin(r);
      page.url = q.url;
      atlas.pages.push(page);   // loads, reloads and frees its texture with the skeleton's
      const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].flatMap(([a, b]) => {
        const x = a * q.width / 2, y = b * q.height / 2;
        return [q.x + x * cos - y * sin, q.y + x * sin + y * cos];
      });
      return { page, corners, front: q.front };
    });
    const model = { key: c.atlasUrl, atlas, quads, place: c.place, data: null, gen: -1 };
    await this.upload(model);
    const loader = new AtlasLoader(atlas);
    model.data = c.jsonUrl ? readJson(await get(c.jsonUrl, 'text'), loader) : readSkel(await get(c.skelUrl, 'bytes'), loader);
    if (loader.missing.length) console.warn('tkspine: regions missing from the atlas:', loader.missing);
    return model;
  }

  // Play an animation on track 0 from the setup pose, and measure its bounds for the fit.
  setAnimation(name, loop = true) {
    const anim = this.skeleton.data.findAnimation(name);
    if (!anim) throw new Error('Animation not found: ' + name);
    this.currentViewport = this.measure(anim);
    if (this.shown) this.shown.viewport = this.currentViewport;   // cache so a resumed show of this model can draw without re-measuring
    this.animationState.clearTracks();
    this.skeleton.setToSetupPose();
    return this.animationState.setAnimationWith(0, anim, loop);
  }
  measure(anim) {
    const sk = this.skeleton, steps = 100, dt = anim.duration > 0 ? anim.duration / steps : 0;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const state = new AnimationState(sk.data, 0);
    state.setAnimationWith(0, anim, true);
    for (let i = 0; i < steps; i++) {
      state.update(i ? dt : 0);
      state.apply(sk);
      sk.updateWorldTransform();
      const b = sk.getBounds();
      if (!b.width && !b.height) continue;
      x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y); x1 = Math.max(x1, b.x + b.width); y1 = Math.max(y1, b.y + b.height);
    }
    sk.setToSetupPose();
    if (x0 === Infinity) return { x: 0, y: 0, width: 100, height: 100, padLeft: 0, padRight: 0, padTop: 0, padBottom: 0 };
    const v = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
    const pct = (s, size) => typeof s === 'string' && s.endsWith('%') ? size * parseFloat(s) / 100 : Number(s) || 0;
    const p = this.config.viewport || {};
    v.padLeft = pct(p.padLeft, v.width); v.padRight = pct(p.padRight, v.width);
    v.padTop = pct(p.padTop, v.height); v.padBottom = pct(p.padBottom, v.height);
    return v;
  }

  // Stop drawing and free the GPU memory of every model loaded here (the player can't be used again).
  stopRendering() {
    this.stopped = true;
    clearTimeout(this.restoreTimer);
    const lose = this.gl && this.gl.getExtension('WEBGL_lose_context');
    if (lose) lose.loseContext();
  }

  drawFrame(now) {
    const delta = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0;
    this.last = now;
    const gl = this.gl, cv = this.canvas;
    if (!gl || this.contextLost || !this.renderer || gl.isContextLost()) return;
    const cw = cv.clientWidth, ch = cv.clientHeight, dpr = window.devicePixelRatio || 1;
    const bw = Math.round(cw * dpr), bh = Math.round(ch * dpr);
    if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
    gl.viewport(0, 0, bw, bh);
    const bg = Color.hex((this.config.backgroundColor || '000000ff').replace('#', ''));
    gl.clearColor(bg.r * bg.a, bg.g * bg.a, bg.b * bg.a, bg.a);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!this.loaded || !this.currentViewport || !cw || !ch) return;

    this.animationState.update(delta);
    this.animationState.apply(this.skeleton);
    if (this.afterPose) this.afterPose(this.skeleton);   // the page may override slots the animation leaves at setup
    this.skeleton.updateWorldTransform();

    // Camera: fit the box (the page's fitBox, else the padded animation bounds), then the user's zoom and pan.
    const v = this.currentViewport;
    const box = this.fitBox || { x: v.x - v.padLeft, y: v.y - v.padBottom, width: v.width + v.padLeft + v.padRight, height: v.height + v.padBottom + v.padTop };
    let zoom = this.config.fitHeight
      ? Math.max(box.height / ch, box.width / (cw * 1.25))   // fill the height; the sides may overflow by 25%
      : Math.max(box.height / ch, box.width / cw);
    let x = box.x + box.width / 2, y = box.y + box.height / 2;
    if (this.userView) { zoom /= this.userView.zoom; x += this.userView.x; y += this.userView.y; }
    this.lastCamera = { zoom, x, y };
    // World to clip space, with an optional camera roll (rotate about the camera centre, then scale to clip).
    const sx = 2 / (cw * zoom), sy = 2 / (ch * zoom);
    const rad = (this.roll || 0) * Math.PI / 180, c = Math.cos(rad), s = Math.sin(rad);
    const proj = this.roll
      ? new Float32Array([sx * c, sy * s, 0, -sx * s, sy * c, 0, sx * (s * y - c * x), -sy * (s * x + c * y), 1])
      : new Float32Array([sx, 0, 0, 0, sy, 0, -x * sx, -y * sy, 1]);
    const { quads, place } = this.shown, r = this.renderer;
    const drawQuads = front => {
      for (const q of quads) if (!q.front === !front && q.page.texture) r.quad(q.page.texture, q.corners);
      r.flush();
    };
    r.begin(proj);
    drawQuads(false);
    if (place) {
      // A placed skeleton (scene `pos`) still follows the camera roll: pos[2] is a turn ON TOP of the roll, not
      // instead of it. Combine the roll (rad) with pos[2], and roll the placement offset too. Equals proj x place
      // and is identical to the old matrix at roll 0, so unrolled scenes are unaffected (Dumper).
      const a = place[2] * Math.PI / 180 + rad, ca = Math.cos(a), sa = Math.sin(a), dx = place[0] - x, dy = place[1] - y;
      r.begin(new Float32Array([sx * ca, sy * sa, 0, -sx * sa, sy * ca, 0, sx * (c * dx - s * dy), sy * (s * dx + c * dy), 1]));
    }
    r.draw(this.skeleton);
    if (place) r.begin(proj);
    drawQuads(true);
    if (this.extras.length) {   // extra VN actors, each posed in world space (x, y, scale, flip) and faded (alpha), over the main model
      r.begin(proj);
      for (const a of this.extras) {
        if (!a.visible || !a.skeleton) continue;
        a.animationState.update(delta);
        a.animationState.apply(a.skeleton);
        if (this.afterExtra) this.afterExtra(a);   // the page may set the actor's face/layers after the animation
        const ps = a.poseScale == null ? 1 : a.poseScale;   // the character's own prefab scale (keeps a differently-scaled extra at the right size). The pose OFFSET is applied RAW (not * ps), so the same character stands at the same height as main or extra (Dumper, matches the main's raw offset).
        a.skeleton.x = a.x + (a.poseX || 0) * (a.flip ? -1 : 1); a.skeleton.y = a.y + (a.poseY || 0);
        a.skeleton.scaleX = a.scale * ps * (a.flip ? -1 : 1); a.skeleton.scaleY = a.scale * ps;
        a.skeleton.color.a = a.alpha == null ? 1 : a.alpha;
        a.skeleton.updateWorldTransform();
        r.draw(a.skeleton);
      }
      r.flush();
    }
    // The page may draw particle effects (op51-55) over the scene, in the same world->clip space the scene uses.
    if (this.afterFrame) this.afterFrame(gl, proj, delta, this.lastCamera);
  }
}
TK.Player = Player;

global.TK = TK;
})(typeof window !== 'undefined' ? window : globalThis);
