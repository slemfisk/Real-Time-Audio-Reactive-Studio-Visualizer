import type { ShaderSceneModule } from '../../types/studio';
import { COMMON_UBO_HEADER } from '../shaderCommon';

/**
 * Monolith Grid: a raymarched field of bevelled obsidian slabs over a mirror-polished grid
 * floor, seen from a camera gliding down an open boulevard between them.
 *
 * - Sub-bass lifts the pillars and pushes the camera forward.
 * - Onsets (spectral flux, uBeatPulse) fire rim light along the pillar edges.
 * - Mid energy thickens the fog.
 * - One loop of at most 48 steps serves the primary ray and, after it meets the floor, its
 *   mirrored reflection ray. Rays leave early above the tallest pillar or past the far plane.
 * - The floor plane is intersected exactly; the loop only looks for slabs. It sphere-traces the
 *   slab a ray is about to meet and crosses any other cell in a single step.
 *
 * The scene is infinite and drawn in short-side frame units, so 16:9, 9:16 and 1:1 exports
 * show the same field of view on the short side with nothing stretched or cropped.
 */
export const MONOLITH_GRID_SCENE: ShaderSceneModule = {
  id: 'monolith_grid',
  name: 'Monolith Grid',
  category: 'Brutalist · Melodic Techno',
  description:
    'Raymarched obsidian monoliths over a mirrored grid floor. Sub-bass lifts the slabs and pushes the camera, onsets fire edge rim light, mids thicken the fog.',
  parameters: [
    { key: 'uBaseColor', label: 'Obsidian Stone', type: 'color', defaultValue: [0.035, 0.036, 0.045] },
    { key: 'uAccentColor', label: 'Rim Emission', type: 'color', defaultValue: [1.0, 0.16, 0.22] },
    { key: 'uGeometryScale', label: 'Geometry Scale', type: 'float', min: 0.6, max: 1.6, step: 0.01, defaultValue: 1.0, modulatable: true },
    { key: 'uFeedbackMix', label: 'Feedback Decay', type: 'float', min: 0, max: 0.95, step: 0.01, defaultValue: 0.5, modulatable: true },
    { key: 'uChromaShift', label: 'Chromatic Shift', type: 'float', min: 0, max: 1, step: 0.01, defaultValue: 0.25, modulatable: true },
    { key: 'uReactivityGain', label: 'Reactivity Gain', type: 'float', min: 0, max: 2, step: 0.01, defaultValue: 1.0, modulatable: true },
  ],
  fragmentSource: `${COMMON_UBO_HEADER}
precision highp int;

uniform float uGeometryScale;
uniform float uChromaShift;
uniform float uReactivityGain;

const int MAX_STEPS = 48;          // one budget for the primary ray and its floor reflection
const float MAX_DIST = 64.0;
const float CELL = 2.6;            // pillar grid pitch
const float HALF_CELL = 1.3;
const float MAX_HALF_WIDTH = 0.6;  // widest pillar half-extent, bevel included
const float MARGIN = HALF_CELL - MAX_HALF_WIDTH;   // empty band either side of every cell border
const float BEVEL = 0.05;
const float FOCAL = 1.75;

mat2 rot2(float a) {
  float s = sin(a), c = cos(a);
  return mat2(c, -s, s, c);
}

// Integer PCG hash: the same bits on every GPU, so offline renders are reproducible
uvec3 pcg3d(uvec3 v) {
  v = v * 1664525u + 1013904223u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v ^= v >> 16u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  return v;
}

vec3 cellHash(vec2 id) {
  return vec3(pcg3d(uvec3(ivec3(int(id.x), int(id.y), 1907)))) * (1.0 / 4294967295.0);
}

// Explicit LOD: safe to sample inside the raymarch loop on every backend
float spectrumLod(float x) {
  return clamp(textureLod(uAudioTex, vec2(clamp(x, 0.002, 0.998), 0.25), 0.0).r, 0.0, 1.0);
}

float subLift() {
  return clamp(uSub, 0.0, 1.5) * uReactivityGain;
}

// One slab per grid cell. Column 0 stays open: the boulevard the camera travels down.
void pillarAt(vec2 xz, out vec2 local, out vec3 h, out float height, out vec2 halfW, out float spec, out float avenue) {
  vec2 id = floor(xz / CELL + 0.5);
  local = xz - id * CELL;
  h = cellHash(id);
  avenue = 1.0 - step(0.5, abs(id.x));
  // Inner columns follow the low end of the spectrum, outer columns the highs
  spec = spectrumLod(0.03 + (abs(id.x) - 1.0) * 0.06 + h.y * 0.1);
  height = (1.2 + h.x * h.x * 4.4) * (0.85 + spec * 0.5 * uReactivityGain) + subLift() * (0.35 + h.z * 1.5);
  halfW = mix(vec2(0.32, 0.56), vec2(0.56, 0.32), step(0.5, h.y));
}

// Bevelled box from below the floor up to the slab's height, in cell-local coordinates
float slabDistance(vec2 local, float y, float height, vec2 halfW) {
  vec3 lp = vec3(local.x, y - (height - 1.0) * 0.5, local.y);
  vec3 q = abs(lp) - (vec3(halfW.x, (height + 1.0) * 0.5, halfW.y) - BEVEL);
  return length(max(q, 0.0)) + min(max(q.x, max(q.y, q.z)), 0.0) - BEVEL;
}

// Distance to the slabs. The floor is a plane and is intersected analytically in main.
float mapScene(vec3 p) {
  vec2 local; vec3 h; float height; vec2 halfW; float spec; float avenue;
  pillarAt(p.xz, local, h, height, halfW, spec, avenue);
  float box = slabDistance(local, p.y, height, halfW);

  // Neighbouring slabs differ in height, so the own-cell distance can overshoot into them.
  // Capping it at the cell border plus the empty margin keeps it a true lower bound.
  float bx = HALF_CELL - abs(local.x);
  float bz = HALF_CELL - abs(local.y);
  float bound = mix(min(bx, bz), bx, avenue) + MARGIN;
  return min(mix(box, 1e4, avenue), bound);
}

// How far the march may safely advance along the ray from p. Sphere tracing alone crawls in
// steps of about MARGIN wherever the ray runs near a cell border, and grazing rays ran out of
// steps. A ray that will not meet this cell's slab instead leaves the cell in one step, and also
// crosses the empty band of width MARGIN that lines every cell border. A ray that will meet the
// slab sphere-traces its bevelled SDF.
float marchStep(vec3 p, vec3 sgn, vec3 invRd) {
  vec2 local; vec3 h; float height; vec2 halfW; float spec; float avenue;
  pillarAt(p.xz, local, h, height, halfW, spec, avenue);
  vec2 exitT = (sgn.xz * HALF_CELL - local) * invRd.xz;
  float leave = mix(min(exitT.x, exitT.y), exitT.x, avenue) + MARGIN;   // the avenue ends only at its x borders

  // Exact ray test against the square box that contains the bevelled slab
  vec3 lp = vec3(local.x, p.y, local.y);
  vec3 ta = (vec3(-halfW.x, -1.0, -halfW.y) - lp) * invRd;
  vec3 tb = (vec3(halfW.x, height, halfW.y) - lp) * invRd;
  vec3 tn = min(ta, tb);
  vec3 tf = max(ta, tb);
  float tNear = max(max(tn.x, tn.y), tn.z);
  float tFar = min(min(tf.x, tf.y), tf.z);
  float meets = step(tNear, tFar) * step(0.0, tFar) * (1.0 - avenue);
  // A select, not mix(): leave can be huge down the avenue, and a + t * (b - a) would lose b
  return meets > 0.5 ? slabDistance(local, p.y, height, halfW) * 0.9 : leave;
}

vec3 calcNormal(vec3 p) {
  const vec2 k = vec2(1.0, -1.0);
  const float e = 0.0015;
  return normalize(
    k.xyy * mapScene(p + k.xyy * e) +
    k.yyx * mapScene(p + k.yyx * e) +
    k.yxy * mapScene(p + k.yxy * e) +
    k.xxx * mapScene(p + k.xxx * e)
  );
}

vec3 skyColor(vec3 d, vec3 accent, vec3 fogCol) {
  float up = clamp(d.y, 0.0, 1.0);
  vec3 c = mix(fogCol, uBaseColor * 0.35, smoothstep(0.0, 0.45, up));
  return c + accent * 0.08 * exp(-abs(d.y) * 22.0);   // thin emissive haze on the horizon
}

// What polished obsidian mirrors: the sky above the horizon and the dark floor below it, which
// fades into the fog towards the horizon
vec3 mirrorColor(vec3 r, vec3 accent, vec3 fogCol) {
  vec3 floorTone = uBaseColor * 0.25 + accent * 0.015;
  return mix(skyColor(r, accent, fogCol), floorTone, smoothstep(0.0, 0.2, -r.y));
}

vec3 shadePillar(vec3 pos, vec3 dir, float dist, float pxAngle, vec3 accent, vec3 fogCol) {
  vec2 local; vec3 h; float height; vec2 halfW; float spec; float avenue;
  pillarAt(pos.xz, local, h, height, halfW, spec, avenue);

  vec3 n = calcNormal(pos);
  vec3 v = -dir;
  vec3 keyDir = normalize(vec3(-0.35, 0.8, 0.5));
  float ndl = max(dot(n, keyDir), 0.0);
  float ndv = max(dot(n, v), 0.0);
  float fres = 0.04 + 0.96 * pow(1.0 - ndv, 5.0);
  float specHi = pow(max(dot(n, normalize(keyDir + v)), 0.0), 96.0);
  float ao = 0.3 + 0.7 * smoothstep(0.0, 1.8, pos.y);

  // Polished obsidian: almost no diffuse, a sharp key highlight and a Fresnel sky reflection
  vec3 c = uBaseColor * (0.3 + 0.9 * ndl) * ao;
  c += mirrorColor(reflect(dir, n), accent, fogCol) * fres;
  c += vec3(0.8, 0.85, 1.0) * specHi * 0.3;

  // On a face one axis sits at its border; the next-closest axis is the distance to an edge
  vec3 e = vec3(halfW.x - abs(local.x), height - pos.y, halfW.y - abs(local.y));
  float eMin = min(e.x, min(e.y, e.z));
  float eMax = max(e.x, max(e.y, e.z));
  float edgeDist = max(e.x + e.y + e.z - eMin - eMax, 0.0);
  float footprint = dist * pxAngle;
  float rimLine = 1.0 - smoothstep(0.03, 0.03 + footprint * 1.5, edgeDist);
  float rimGlow = exp(-edgeDist * 14.0);

  // Onset rim pulse: about 70% of the slabs answer, and the bright front climbs the edges as the
  // onset envelope decays
  float flux = clamp(uBeatPulse, 0.0, 1.0);
  float fires = step(0.3, h.z);
  float front = exp(-abs(pos.y - (1.0 - flux) * height) * 2.5);
  float emit = 0.06 + spec * 0.4 * uReactivityGain + flux * uReactivityGain * fires * (1.1 + 2.4 * front);
  vec3 rimCol = shiftHue(accent, (h.y - 0.5) * uChromaShift * 0.5);
  return c + rimCol * emit * (rimLine + rimGlow * 0.18);
}

vec3 shadeFloor(vec3 pos, float dist, vec3 rd, float pxAngle, vec3 accent) {
  // Grazing rays stretch the pixel footprint along the floor; lines fade out before they alias
  float footprint = dist * pxAngle / max(-rd.y, 0.02);
  vec2 major = abs(fract(pos.xz / CELL) - 0.5) * CELL;
  vec2 minor = abs(fract(pos.xz / (CELL * 0.25)) - 0.5) * (CELL * 0.25);
  float lineMajor = (1.0 - smoothstep(0.018, 0.018 + footprint, min(major.x, major.y))) * (1.0 - smoothstep(0.4, 1.3, footprint));
  float lineMinor = (1.0 - smoothstep(0.006, 0.006 + footprint, min(minor.x, minor.y))) * (1.0 - smoothstep(0.08, 0.3, footprint));
  float pulse = 0.1 + clamp(uBass, 0.0, 1.5) * 0.3 * uReactivityGain;
  return uBaseColor * 0.25 + accent * (lineMajor * pulse + lineMinor * 0.025);
}

void main() {
  vec2 uv = frameCoord(vUv);
  float gs = uGeometryScale;
  float sub = subLift();
  vec3 accent = uAccentColor;
  vec3 fogCol = uBaseColor * 1.6 + accent * (0.018 + clamp(uMid, 0.0, 1.5) * 0.03);
  float fogDensity = (0.03 + clamp(uMid, 0.0, 1.5) * 0.06 * uReactivityGain) * gs;

  // The march runs in pattern units. Geometry Scale lowers the camera and thickens the fog, so the
  // slabs read larger; it never moves the pattern, so modulating it cannot make the field jump.
  vec3 ro = vec3(sin(uTime * 0.13) * 0.35, (1.15 + 0.08 * sin(uTime * 0.21)) / gs, uTime * 1.35 + sub * 0.85);
  vec3 rd = normalize(vec3(uv, FOCAL));
  rd.yz = rot2(-(0.07 + 0.03 * sin(uTime * 0.09))) * rd.yz;
  rd.xz = rot2(0.1 * sin(uTime * 0.07)) * rd.xz;

  float ceiling = 5.6 * (0.85 + 0.5 * uReactivityGain) + sub * 1.85 + 0.25;

  // The floor is a plane, so the primary ray's floor hit is solved exactly and only the slabs are
  // marched. Marching the plane as well crawls at grazing angles and runs out of steps short of it.
  float tFloor = ro.y / max(-rd.y, 1e-4);
  float limit = min(tFloor, MAX_DIST);
  vec3 reflDir = vec3(rd.x, -rd.y, rd.z);

  vec3 orig = ro;
  vec3 dir = rd;
  vec3 sgn = 2.0 * step(0.0, rd) - 1.0;
  vec3 invRd = sgn / max(abs(rd), vec3(1e-6));
  float t = 0.0;
  float travelled = 0.0;   // primary distance already spent, once the ray has bounced
  float bounced = 0.0;

  for (int i = 0; i < MAX_STEPS; i++) {
    float d = marchStep(orig + dir * t, sgn, invRd);
    if (d < 0.0008 + 0.0009 * (travelled + t)) break;
    t += d;
    if (t >= limit) {
      // Past the far plane, or the reflection got away. A ray down the open avenue can step a
      // very long way at once, so it stops at the limit rather than out in float garbage.
      t = limit;
      if (bounced > 0.5 || tFloor >= MAX_DIST) break;
      // That step was slab-free and reached the floor: the rest of the budget goes to the
      // mirrored ray, which starts from the exact hit point
      bounced = 1.0;
      travelled = tFloor;
      orig = vec3(ro.x + rd.x * tFloor, 0.0, ro.z + rd.z * tFloor);
      dir = reflDir;
      sgn.y = -sgn.y;
      invRd.y = -invRd.y;
      t = 0.0;
      limit = MAX_DIST - tFloor;
    }
    if (orig.y + dir.y * t > ceiling && dir.y > 0.0) break;
  }

  // Hits are settled from where the ray stopped, not from a flag set inside the loop: on ANGLE's
  // D3D11 backend a flag written just before the break read back as 0, and every slab drew as sky.
  vec3 endPos = orig + dir * t;
  float hitPillar = step(mapScene(endPos), 0.0016 + 0.0018 * (travelled + t)) * step(t, limit * 0.9999);
  // A downward ray that ran out of steps before the floor still lands on it
  float onFloor = max(bounced, (1.0 - hitPillar) * step(tFloor, MAX_DIST));

  float pxAngle = 2.0 / (min(uResolution.x, uResolution.y) * FOCAL);
  vec3 col = skyColor(mix(rd, reflDir, onFloor), accent, fogCol);
  if (hitPillar > 0.5) {
    vec3 surf = shadePillar(endPos, dir, travelled + t, pxAngle, accent, fogCol);
    col = mix(surf, fogCol, 1.0 - exp(-fogDensity * t));
  }
  if (onFloor > 0.5) {
    float fres = 0.04 + 0.96 * pow(1.0 - clamp(-rd.y, 0.0, 1.0), 5.0);
    col = shadeFloor(ro + rd * tFloor, tFloor, rd, pxAngle, accent) + col * mix(0.1, 0.85, fres);
    col = mix(col, fogCol, 1.0 - exp(-fogDensity * tFloor));
  }

  // Forward motion trails: last frame zoomed in a little about the centre (a uniform zoom in
  // pixels on every aspect), with red and blue zoomed apart by the chromatic shift. Only bright
  // light (rims, the horizon glow) leaves a trail: letting the fog and sky trail too washed into
  // the dark faces whenever the camera lurched on a sub hit, and the slabs looked like glass.
  vec2 c = vUv - 0.5;
  float zoom = 0.0015 + sub * 0.0035;
  float split = uChromaShift * 0.003;
  vec3 prev = vec3(
    texture(uPrevFrame, 0.5 + c * (1.0 - zoom - split)).r,
    texture(uPrevFrame, 0.5 + c * (1.0 - zoom)).g,
    texture(uPrevFrame, 0.5 + c * (1.0 - zoom + split)).b
  );
  float glow = smoothstep(0.15, 0.6, dot(prev, vec3(0.2126, 0.7152, 0.0722)));
  col += max(prev * 0.9 - col, vec3(0.0)) * (uFeedbackMix * glow);

  fragColor = vec4(max(col, vec3(0.0)), 1.0);
}
`,
};
