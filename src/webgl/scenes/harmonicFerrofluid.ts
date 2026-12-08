import type { ShaderSceneModule } from '../../types/studio';
import { COMMON_UBO_HEADER } from '../shaderCommon';

/**
 * Harmonic Ferrofluid: a dark liquid-metal surface seen from above.
 *
 * - Shape: a domain-warped, 4-octave gradient-noise FBM (3D: x, y, time). Sub-bass raises
 *   magnetic spikes around a pole at the frame centre, and bass sends harmonic ripples out from it.
 * - Normals are analytic. Every layer returns its gradient, and the warp's Jacobian carries the
 *   gradient back to frame space, so no finite-difference re-evaluation is needed.
 * - Bass and RMS raise the viscosity (smoother, heavier folds) and the low-frequency amplitude.
 *   Highs and air feed the finest octave and the chromatic dispersion on specular ridges.
 * - Schlick Fresnel over a studio softbox environment.
 * - The previous frame is advected along the surface's level-set flow for smooth fluid trails.
 *
 * Branchless: no if statements, and the only loop is the fixed 4-octave FBM. Everything is laid
 * out in short-side frame units, so the pole and its ripples stay round and centred on every
 * export aspect.
 */
export const HARMONIC_FERROFLUID_SCENE: ShaderSceneModule = {
  id: 'harmonic_ferrofluid',
  name: 'Harmonic Ferrofluid',
  category: 'Organic · Dark Cinematic',
  description:
    'Domain-warped liquid metal with analytic normals and Schlick Fresnel. Bass and RMS thicken it and raise slow waves, sub-bass pulls up magnetic spikes, highs add ripples and dispersion.',
  parameters: [
    { key: 'uBaseColor', label: 'Liquid Metal Tint', type: 'color', defaultValue: [0.045, 0.045, 0.06] },
    { key: 'uAccentColor', label: 'Kicker Light', type: 'color', defaultValue: [0.5, 0.38, 1.0] },
    { key: 'uGeometryScale', label: 'Geometry Scale', type: 'float', min: 0.5, max: 2.0, step: 0.01, defaultValue: 1.0, modulatable: true },
    { key: 'uFeedbackMix', label: 'Feedback Decay', type: 'float', min: 0, max: 0.95, step: 0.01, defaultValue: 0.6, modulatable: true },
    { key: 'uChromaShift', label: 'Chromatic Shift', type: 'float', min: 0, max: 1, step: 0.01, defaultValue: 0.35, modulatable: true },
    { key: 'uReactivityGain', label: 'Reactivity Gain', type: 'float', min: 0, max: 2, step: 0.01, defaultValue: 1.0, modulatable: true },
  ],
  fragmentSource: `${COMMON_UBO_HEADER}
precision highp int;

uniform float uGeometryScale;
uniform float uChromaShift;
uniform float uReactivityGain;

// Octave transform: a 36.87 degree rotation times lacunarity 2
const mat2 OCTAVE = mat2(1.6, 1.2, -1.2, 1.6);
const float SPIKE_FREQ = 2.6;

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

vec3 latticeGradient(vec3 cell) {
  return vec3(pcg3d(uvec3(ivec3(cell)))) * (2.0 / 4294967295.0) - 1.0;
}

// 3D gradient noise with quintic interpolation: value in x, analytic gradient in yzw
vec4 noised(vec3 x) {
  vec3 i = floor(x);
  vec3 f = fract(x);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec3 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);

  vec3 ga = latticeGradient(i + vec3(0.0, 0.0, 0.0));
  vec3 gb = latticeGradient(i + vec3(1.0, 0.0, 0.0));
  vec3 gc = latticeGradient(i + vec3(0.0, 1.0, 0.0));
  vec3 gd = latticeGradient(i + vec3(1.0, 1.0, 0.0));
  vec3 ge = latticeGradient(i + vec3(0.0, 0.0, 1.0));
  vec3 gf = latticeGradient(i + vec3(1.0, 0.0, 1.0));
  vec3 gg = latticeGradient(i + vec3(0.0, 1.0, 1.0));
  vec3 gh = latticeGradient(i + vec3(1.0, 1.0, 1.0));

  float va = dot(ga, f - vec3(0.0, 0.0, 0.0));
  float vb = dot(gb, f - vec3(1.0, 0.0, 0.0));
  float vc = dot(gc, f - vec3(0.0, 1.0, 0.0));
  float vd = dot(gd, f - vec3(1.0, 1.0, 0.0));
  float ve = dot(ge, f - vec3(0.0, 0.0, 1.0));
  float vf = dot(gf, f - vec3(1.0, 0.0, 1.0));
  float vg = dot(gg, f - vec3(0.0, 1.0, 1.0));
  float vh = dot(gh, f - vec3(1.0, 1.0, 1.0));

  float value = va + u.x * (vb - va) + u.y * (vc - va) + u.z * (ve - va)
    + u.x * u.y * (va - vb - vc + vd) + u.y * u.z * (va - vc - ve + vg)
    + u.z * u.x * (va - vb - ve + vf) + u.x * u.y * u.z * (-va + vb + vc - vd + ve - vf - vg + vh);

  vec3 grad = ga + u.x * (gb - ga) + u.y * (gc - ga) + u.z * (ge - ga)
    + u.x * u.y * (ga - gb - gc + gd) + u.y * u.z * (ga - gc - ge + gg)
    + u.z * u.x * (ga - gb - ge + gf) + u.x * u.y * u.z * (-ga + gb + gc - gd + ge - gf - gg + gh)
    + du * (vec3(vb, vc, ve) - va
      + u.yzx * vec3(va - vb - vc + vd, va - vc - ve + vg, va - vb - ve + vf)
      + u.zxy * vec3(va - vb - ve + vf, va - vb - vc + vd, va - vc - ve + vg)
      + u.yzx * u.zxy * (-va + vb + vc - vd + ve - vf - vg + vh));

  return vec4(value, grad);
}

// Surface height (x) and its analytic gradient with respect to frame coordinates (yz)
vec3 liquidSurface(vec2 p0, float viscosity) {
  float gain = uReactivityGain;
  float scale = 1.6 / uGeometryScale;
  vec2 p = p0 * scale;
  float t = uTime * 0.06;

  // Domain warp: two slow noise fields displace the lookup point. Their gradients form the warp's
  // Jacobian, which carries the FBM gradient back to p exactly.
  float warpK = 0.75 + 0.45 * viscosity;
  vec4 w1 = noised(vec3(p * 0.5, t + 11.3));
  vec4 w2 = noised(vec3(p * 0.5 + vec2(5.2, 1.3), t + 27.9));
  vec2 q = p + warpK * vec2(w1.x, w2.x);
  mat2 jac = mat2(1.0) + (warpK * 0.5) * mat2(w1.y, w2.y, w1.z, w2.z);

  // 4-octave FBM: bass sets the lowest octave, highs and air the finest, viscosity the roughness
  float lowAmp = 1.0 + clamp(uBass * gain, 0.0, 2.0) * 0.9;
  float microAmp = 0.25 + clamp((uAir * 1.1 + uHighMid * 0.5) * gain, 0.0, 2.0) * 0.9;
  float persistence = mix(0.52, 0.34, viscosity);
  float h = 0.0;
  vec2 gq = vec2(0.0);
  float amp = 0.55;
  mat2 m = mat2(1.0);
  for (int i = 0; i < 4; i++) {
    float fi = float(i);
    vec4 n = noised(vec3(m * q, t * (1.0 + fi * 0.6) + fi * 4.1));
    float octAmp = amp * mix(1.0, lowAmp, step(fi, 0.5)) * mix(1.0, microAmp, step(2.5, fi));
    h += octAmp * n.x;
    gq += octAmp * (n.yz * m);   // d/dq of n(m q) is transpose(m) times the noise gradient
    amp *= persistence;
    m = OCTAVE * m;
  }

  // Magnetic spikes: a hexagonal lattice of cones, riding the warped surface, that sub-bass
  // raises around the pole at the frame centre
  vec2 hp = q * SPIKE_FREQ;
  vec2 hs = vec2(1.0, 1.7320508);
  vec4 hc = floor(vec4(hp, hp - vec2(0.5, 1.0)) / hs.xyxy) + 0.5;
  vec4 hl = vec4(hp - hc.xy * hs, hp - (hc.zw + 0.5) * hs);
  vec2 lv = mix(hl.zw, hl.xy, step(dot(hl.xy, hl.xy), dot(hl.zw, hl.zw)));
  float hr = length(lv);
  float cone = max(0.0, 1.0 - hr * 2.0);
  float pole = exp(-dot(p0, p0) * 2.4);
  float spikeAmp = clamp(uSub * gain, 0.0, 1.5) * 0.35;
  float spike = spikeAmp * pole * cone * cone * cone;
  vec2 gSpikeQ = spikeAmp * pole * 3.0 * cone * cone * -2.0 * SPIKE_FREQ * (lv / max(hr, 1e-4));
  vec2 gSpikePole = spike * -4.8 * p0;

  // Harmonic standing ripples from the pole; bass sets their amplitude
  float rr = length(p0) + 1e-4;
  float waveAmp = 0.05 + clamp(uBass * gain, 0.0, 2.0) * 0.11;
  float phase = rr * 9.0 - uTime * 1.7;
  float env = exp(-rr * 0.9);
  float ripple = waveAmp * sin(phase) * env;
  vec2 gRipple = waveAmp * env * (9.0 * cos(phase) - 0.9 * sin(phase)) * (p0 / rr);

  vec2 gradP0 = ((gq + gSpikeQ) * jac) * scale + gSpikePole + gRipple;
  return vec3(h + spike + ripple, gradP0);
}

// Studio environment mirrored by the metal: an overhead softbox (its edge traces the surface's
// undulations as contours), a key softbox, a strip light and a coloured kicker
vec3 studioEnv(vec3 r, vec3 accent) {
  float overhead = smoothstep(0.9, 0.975, dot(r, normalize(vec3(0.18, 0.3, 1.0))));
  float key = pow(max(dot(r, normalize(vec3(-0.5, 0.62, 0.6))), 0.0), 36.0);
  float strip = smoothstep(0.9, 0.97, dot(r, normalize(vec3(0.62, 0.2, 0.76))));
  float kicker = pow(max(dot(r, normalize(vec3(0.55, -0.6, 0.58))), 0.0), 10.0);
  vec3 ambient = mix(uBaseColor * 0.6, accent * 0.06, clamp(r.y * 0.5 + 0.5, 0.0, 1.0));
  return ambient + vec3(0.85, 0.88, 0.95) * overhead * 0.6 + vec3(1.0, 0.96, 0.9) * key * 1.5
    + vec3(0.9, 0.95, 1.0) * strip * 0.45 + accent * kicker * 1.4;
}

vec3 shadeMetal(vec3 n, vec3 v, vec3 accent) {
  float ndv = clamp(dot(n, v), 0.0, 1.0);
  vec3 f0 = vec3(0.16) + uBaseColor * 0.6;
  vec3 fres = f0 + (1.0 - f0) * pow(1.0 - ndv, 5.0);   // Schlick
  vec3 keyDir = normalize(vec3(-0.5, 0.62, 0.6));
  float spec = pow(max(dot(n, normalize(keyDir + v)), 0.0), 220.0);
  return studioEnv(reflect(-v, n), accent) * fres
    + vec3(1.0, 0.97, 0.92) * spec * 3.0 * fres
    + uBaseColor * 0.15;
}

void main() {
  vec2 p0 = frameCoord(vUv);
  float gain = uReactivityGain;
  float viscosity = clamp(0.25 + (uBass * 0.5 + uRms * 0.9) * gain, 0.0, 1.0);

  vec3 surf = liquidSurface(p0, viscosity);
  vec2 grad = surf.yz;

  // Chromatic dispersion: red and blue see the surface slightly steeper and flatter than green.
  // Flat areas are unaffected; colour fringes appear only along specular ridges.
  float highs = clamp((uAir * 1.2 + uHighMid * 0.5) * gain, 0.0, 1.5);
  float dispersion = uChromaShift * (0.08 + highs * 0.14);
  const float bump = 0.15;
  vec3 v = normalize(vec3(-p0 * 0.2, 1.0));
  vec3 nR = normalize(vec3(-grad * bump * (1.0 + dispersion), 1.0));
  vec3 nG = normalize(vec3(-grad * bump, 1.0));
  vec3 nB = normalize(vec3(-grad * bump * (1.0 - dispersion), 1.0));
  vec3 accent = uAccentColor;
  vec3 col = vec3(
    shadeMetal(nR, v, accent).r,
    shadeMetal(nG, v, accent).g,
    shadeMetal(nB, v, accent).b
  );

  // Troughs fall into shadow; a soft round falloff keeps the eye on the pole
  col *= 0.7 + 0.3 * smoothstep(-1.2, 1.2, surf.x);
  col *= mix(0.55, 1.0, exp(-dot(p0, p0) * 0.35));

  // Smooth fluid trails: advect the previous frame along the level-set flow (perpendicular to
  // the gradient, so it swirls without converging), less when the fluid is viscous
  vec2 flow = vec2(-grad.y, grad.x);
  flow /= 1.0 + length(flow);
  vec2 fbUv = clamp(vUv + shortSideToUv(flow * 0.0025 * (1.3 - viscosity)), 0.002, 0.998);
  vec3 prev = texture(uPrevFrame, fbUv).rgb;
  col = mix(col, prev, clamp(uFeedbackMix, 0.0, 0.95) * 0.6);

  fragColor = vec4(max(col, vec3(0.0)), 1.0);
}
`,
};
