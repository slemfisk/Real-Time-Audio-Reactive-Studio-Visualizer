import { SHADER_SCENE_IDS, type ShaderSceneId } from '../shared/sceneRegistry';
import type { ShaderSceneModule } from '../types/studio';
import { HARMONIC_FERROFLUID_SCENE } from './scenes/harmonicFerrofluid';
import { MONOLITH_GRID_SCENE } from './scenes/monolithGrid';
import { PHOSPHOR_VECTORFIELD_SCENE } from './scenes/phosphorVectorfield';
import { COMMON_UBO_HEADER } from './shaderCommon';

export const FULLSCREEN_VERTEX_SHADER = `#version 300 es
precision highp float;
out vec2 vUv;

void main() {
  // Fullscreen triangle via gl_VertexID (zero vertex buffers required)
  vec2 pos = vec2(
    float((gl_VertexID & 1) << 2) - 1.0,
    float((gl_VertexID & 2) << 1) - 1.0
  );
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const SCENE_MODULES: readonly ShaderSceneModule[] = [
  {
    id: 'fluid_spectrum_v2',
    name: 'Obsidian Sub-Wave',
    category: 'Fluid & Oscilloscope',
    description:
      'Advected domain-warped acoustic field paired with precision harmonic oscilloscope ribbons and FBO feedback.',
    parameters: [
      { key: 'uBaseColor', label: 'Deep Field Tint', type: 'color', defaultValue: [0.04, 0.08, 0.14] },
      { key: 'uAccentColor', label: 'Harmonic Phosphor', type: 'color', defaultValue: [0.02, 0.71, 0.83] },
      { key: 'uDisplacement', label: 'Sub Warp Depth', type: 'float', min: 0, max: 1.5, step: 0.01, defaultValue: 0.52, modulatable: true },
      { key: 'uComplexity', label: 'Harmonic Fold', type: 'float', min: 0.1, max: 1.5, step: 0.01, defaultValue: 0.62, modulatable: true },
      { key: 'uSymmetry', label: 'Stereo Mirror', type: 'float', min: 0, max: 1, step: 0.01, defaultValue: 0.35, modulatable: true },
      { key: 'uHueShift', label: 'Spectral Phase', type: 'float', min: -0.5, max: 0.5, step: 0.01, defaultValue: 0.0, modulatable: true },
      { key: 'uFeedbackMix', label: 'Trail Persistence', type: 'float', min: 0, max: 0.96, step: 0.01, defaultValue: 0.82, modulatable: true },
    ],
    fragmentSource: `${COMMON_UBO_HEADER}
mat2 rot(float a) {
  float s = sin(a), c = cos(a);
  return mat2(c, -s, s, c);
}

float gyroid(vec3 p) {
  return dot(sin(p), cos(p.yzx));
}

void main() {
  vec2 p = frameCoord(vUv);

  // Optional stereo-reactive bilateral fold
  vec2 folded = mix(p, vec2(abs(p.x), p.y), uSymmetry * (0.45 + 0.55 * uStereoWidth));

  float r = length(folded);
  float angle = atan(folded.y, folded.x);
  float normAngle = abs(angle) / 3.14159265;

  float spec = sampleSpectrum(normAngle * 0.85 + 0.04);
  float wave = sampleWaveform(vUv.x);

  // Domain-warped gyroid fluid field driven by Sub & Bass
  vec3 q = vec3(folded * (1.8 + uComplexity * 2.6), uTime * 0.24);
  q.xy *= rot(uTime * 0.06 + uSub * 0.45);
  float n1 = gyroid(q + vec3(0.0, 0.0, uBass * 1.4));
  float n2 = gyroid(q * 2.1 + n1 * (0.75 + uDisplacement * (0.6 + uSub * 1.3)));
  float field = abs(n2);

  vec3 accent = shiftHue(uAccentColor, uHueShift + uAir * 0.08);
  vec3 secondary = shiftHue(accent, 0.14 + uStereoWidth * 0.12);

  // Subtle concentric sub-bass pressure rings
  float subRing = smoothstep(0.045, 0.0, abs(r - (0.36 + uSub * 0.34 + spec * 0.16 * uDisplacement)));
  float ridgeGlow = 0.022 / (0.025 + field * field * (2.2 - uMid * 1.1));

  // Precision studio oscilloscope ribbon across horizon
  float oscY = wave * (0.22 + uDisplacement * 0.28) * (0.5 + uRms * 0.9);
  float oscDist = abs(p.y - oscY);
  float oscLine = 0.0045 / (0.0035 + oscDist * oscDist * 14.0);

  // Spectral filament halo
  float haloDist = abs(r - (0.52 + spec * (0.28 + uDisplacement * 0.32)));
  float specHalo = 0.006 / (0.005 + haloDist * 18.0) * (0.35 + spec * 1.4);

  vec3 col = uBaseColor * (0.55 + 0.45 * (1.0 - r * 0.45));
  col += accent * ridgeGlow * (0.28 + uLowMid * 0.85 + uBeatPulse * 0.45);
  col += secondary * specHalo * (0.6 + uHighMid * 1.1);
  col += mix(accent, vec3(1.0), 0.45) * oscLine * (0.55 + uPeak * 0.8);
  col += accent * subRing * (0.4 + uBeatPulse * 0.7);

  // Advected feedback read from ping-pong FBO. The radial flow is converted per axis, so trails
  // spread evenly instead of smearing along the frame's long side (most visible on 9:16).
  vec2 flowDir = normalize(p + vec2(0.0001)) * (0.0025 + uSub * 0.006 * uDisplacement);
  vec2 fbUv = clamp(vUv + shortSideToUv(vec2(n1, n2) * 0.0018 - flowDir), 0.002, 0.998);
  vec3 prev = texture(uPrevFrame, fbUv).rgb;

  vec3 combined = max(col, prev * uFeedbackMix * 0.96);
  combined = mix(col, combined, uFeedbackMix);

  fragColor = vec4(max(combined, vec3(0.0)), 1.0);
}
`,
  },
  {
    id: 'harmonic_torus_3d',
    name: 'Anodized Raymarch Core',
    category: '3D SDF Raymarching',
    description:
      'Raymarched metallic acoustic resonator with 3-point studio rim lighting and 6-band harmonic surface ripples.',
    parameters: [
      { key: 'uBaseColor', label: 'Chamber Obsidian', type: 'color', defaultValue: [0.06, 0.06, 0.09] },
      { key: 'uAccentColor', label: 'Rim Emission', type: 'color', defaultValue: [0.96, 0.62, 0.04] },
      { key: 'uDisplacement', label: 'Acoustic Excursion', type: 'float', min: 0, max: 1.5, step: 0.01, defaultValue: 0.48, modulatable: true },
      { key: 'uComplexity', label: 'Harmonic Lobes', type: 'float', min: 0.1, max: 1.5, step: 0.01, defaultValue: 0.58, modulatable: true },
      { key: 'uSymmetry', label: 'Torus Aperture', type: 'float', min: 0.1, max: 1, step: 0.01, defaultValue: 0.5, modulatable: true },
      { key: 'uHueShift', label: 'Anodize Tint', type: 'float', min: -0.5, max: 0.5, step: 0.01, defaultValue: 0.05, modulatable: true },
      { key: 'uFeedbackMix', label: 'Motion Persistence', type: 'float', min: 0, max: 0.95, step: 0.01, defaultValue: 0.68, modulatable: true },
    ],
    fragmentSource: `${COMMON_UBO_HEADER}
mat2 rot2(float a) {
  float s = sin(a), c = cos(a);
  return mat2(c, -s, s, c);
}

float sdTorus(vec3 p, vec2 t) {
  vec2 q = vec2(length(p.xz) - t.x, p.y);
  return length(q) - t.y;
}

float mapScene(vec3 p) {
  vec3 q = p;
  q.xz *= rot2(uTime * 0.28 + uStereoWidth * 0.4);
  q.xy *= rot2(uTime * 0.19 + uBass * 0.25);

  float lobes = floor(3.0 + uComplexity * 7.0);
  float ang = atan(q.z, q.x);
  float spec = sampleSpectrum(abs(ang) / 3.14159265);

  float majorR = 0.88 + uSymmetry * 0.38 + uSub * 0.18;
  float minorR = 0.24 + uBass * 0.09 + sin(ang * lobes + uTime * 2.2) * 0.045 * (0.4 + uMid * 1.4);

  float d = sdTorus(q, vec2(majorR, minorR));
  // Fine harmonic ripples
  float ripple = sin(q.x * 11.0 + uTime * 3.0) * cos(q.y * 11.0) * sin(q.z * 11.0);
  d -= ripple * 0.032 * uDisplacement * (0.3 + uHighMid * 1.4 + spec * 0.8);

  // Inner floating sub core
  float core = length(p) - (0.28 + uSub * 0.22 + uBeatPulse * 0.09);
  return min(d, core);
}

vec3 calcNormal(vec3 p) {
  vec2 e = vec2(0.0025, 0.0);
  return normalize(vec3(
    mapScene(p + e.xyy) - mapScene(p - e.xyy),
    mapScene(p + e.yxy) - mapScene(p - e.yxy),
    mapScene(p + e.yyx) - mapScene(p - e.yyx)
  ));
}

void main() {
  // The short side gets the fixed field of view. The resonator is composed for 16:9, where its
  // widest pose reaches ~1.07 short-side units from the centre on a kick, past the +-1 a 1:1 or
  // 9:16 frame shows. Frames narrower than 16:9 widen the camera's view by up to 22% so it
  // never clips there; 16:9 and wider frames are unchanged. The 2D background layers keep the
  // plain frame coordinates.
  vec2 uv = frameCoord(vUv);
  float frameAspectRatio = uResolution.x / max(1.0, uResolution.y);
  float narrowFit = mix(1.22, 1.0, smoothstep(1.0, 16.0 / 9.0, frameAspectRatio));

  vec3 ro = vec3(0.0, 0.25, 3.15 - uBeatPulse * 0.18);
  vec3 rd = normalize(vec3(uv * narrowFit, -1.65));

  float t = 0.0;
  float glowAcc = 0.0;
  bool hit = false;

  for (int i = 0; i < 56; i++) {
    vec3 p = ro + rd * t;
    float d = mapScene(p);
    glowAcc += 0.012 / (0.045 + abs(d) * 6.5);
    if (d < 0.002) {
      hit = true;
      break;
    }
    if (t > 6.5) break;
    t += d * 0.82;
  }

  vec3 accent = shiftHue(uAccentColor, uHueShift);
  vec3 coolRim = shiftHue(accent, 0.42);
  vec3 col = uBaseColor * (0.7 - 0.25 * length(uv));

  if (hit) {
    vec3 pos = ro + rd * t;
    vec3 n = calcNormal(pos);
    vec3 v = normalize(ro - pos);

    // 3-Point Studio Lighting (Warm Key, Cool Fill, Crisp Back Rim)
    vec3 keyDir = normalize(vec3(1.2, 1.5, 1.3));
    vec3 fillDir = normalize(vec3(-1.4, -0.4, 0.8));
    float diffKey = max(dot(n, keyDir), 0.0);
    float diffFill = max(dot(n, fillDir), 0.0);
    float fresnel = pow(1.0 - max(dot(n, v), 0.0), 3.4);
    vec3 halfVec = normalize(keyDir + v);
    float specHit = pow(max(dot(n, halfVec), 0.0), 42.0);

    vec3 metalBase = mix(vec3(0.07, 0.08, 0.1), accent * 0.35, 0.4 + uMid * 0.4);
    col = metalBase * (0.25 + diffKey * 1.15) + coolRim * diffFill * 0.22;
    col += accent * specHit * (0.85 + uHighMid * 1.1);
    col += mix(accent, coolRim, 0.35) * fresnel * (1.1 + uSub * 1.2 + uBeatPulse * 0.8);
  }

  // Volumetric studio haze + subtle background waveform horizon
  col += accent * glowAcc * (0.045 + uRms * 0.09 + uAir * 0.07);
  float bgWave = sampleWaveform(vUv.x) * 0.18;
  col += coolRim * (0.002 / (0.004 + abs(uv.y - bgWave) * 8.0)) * (0.25 + uAir * 0.7);

  vec3 prev = texture(uPrevFrame, clamp(vUv * 0.996 + 0.002, 0.002, 0.998)).rgb;
  col = mix(col, max(col, prev * 0.92), uFeedbackMix * 0.75);

  fragColor = vec4(max(col, vec3(0.0)), 1.0);
}
`,
  },
  {
    id: 'spectral_horizon',
    name: 'Mastering Horizon Grid',
    category: 'Telemetry & Analyzer',
    description:
      'Perspective spectrographic terrain combined with a precision stereo phase vectorscope ring.',
    parameters: [
      { key: 'uBaseColor', label: 'Console Slate', type: 'color', defaultValue: [0.03, 0.05, 0.09] },
      { key: 'uAccentColor', label: 'Analyzer Trace', type: 'color', defaultValue: [0.06, 0.71, 0.83] },
      { key: 'uDisplacement', label: 'Peak Elevation', type: 'float', min: 0.1, max: 1.5, step: 0.01, defaultValue: 0.65, modulatable: true },
      { key: 'uComplexity', label: 'Grid Density', type: 'float', min: 0.2, max: 1.5, step: 0.01, defaultValue: 0.6, modulatable: true },
      { key: 'uSymmetry', label: 'Center Balance', type: 'float', min: 0, max: 1, step: 0.01, defaultValue: 0.65, modulatable: true },
      { key: 'uHueShift', label: 'Trace Hue', type: 'float', min: -0.5, max: 0.5, step: 0.01, defaultValue: 0.0, modulatable: true },
      { key: 'uFeedbackMix', label: 'Waterfall Decay', type: 'float', min: 0, max: 0.96, step: 0.01, defaultValue: 0.84, modulatable: true },
    ],
    fragmentSource: `${COMMON_UBO_HEADER}
void main() {
  vec2 p = frameCoord(vUv);

  vec3 accent = shiftHue(uAccentColor, uHueShift);
  vec3 peakAmber = vec3(0.96, 0.62, 0.04);

  vec3 col = uBaseColor * (0.5 + 0.5 * vUv.y);

  // Perspective acoustic floor in lower hemisphere
  float horizon = 0.08;
  if (p.y < horizon) {
    float depth = 0.35 / max(0.03, horizon - p.y);
    float gx = p.x * depth * 0.42;
    float specCoord = mix(clamp(gx * 0.5 + 0.5, 0.0, 1.0), abs(gx) * 0.55, uSymmetry);
    float spec = sampleSpectrum(specCoord);

    float elevation = spec * uDisplacement * 0.65;
    float gz = depth + uTime * (1.8 + uBass * 1.2);

    float gridFreq = 3.5 + uComplexity * 6.5;
    float lineX = smoothstep(0.08, 0.0, abs(fract(gx * gridFreq * 0.35) - 0.5));
    float lineZ = smoothstep(0.09, 0.0, abs(fract(gz * 0.55 - elevation * 2.4) - 0.5));

    float distFade = exp(-depth * 0.16);
    vec3 traceCol = mix(accent, peakAmber, smoothstep(0.62, 0.95, spec));
    col += traceCol * (lineX * 0.55 + lineZ * 0.85) * distFade * (0.35 + spec * 1.5);
  }

  // Upper precision 64-bar logarithmic spectrum & phase ring
  float barCount = floor(48.0 + uComplexity * 48.0);
  float xMirror = mix(vUv.x, abs(vUv.x * 2.0 - 1.0), uSymmetry);
  float cellX = floor(xMirror * barCount) / barCount;
  float barLocalX = fract(xMirror * barCount);
  float barSpec = sampleSpectrum(cellX * 0.92 + 0.02);

  float barTop = -0.05 + barSpec * (0.55 + uDisplacement * 0.35);
  if (p.y >= -0.05 && p.y <= barTop && barLocalX > 0.18 && barLocalX < 0.82) {
    float hNorm = (p.y + 0.05) / max(0.05, barTop + 0.05);
    vec3 barCol = mix(accent * 0.65, peakAmber, smoothstep(0.7, 1.0, hNorm));
    col += barCol * (0.45 + 0.55 * hNorm);
  }

  // Center stereo correlation halo
  vec2 ringP = p - vec2(0.0, 0.32);
  float ringR = length(ringP);
  float waveMod = sampleWaveform(atan(ringP.y, ringP.x) / 6.2831853 + 0.5);
  float targetR = 0.24 + uStereoWidth * 0.12 + waveMod * 0.06 * (0.4 + uRms);
  float halo = 0.0035 / (0.003 + abs(ringR - targetR) * 14.0);
  col += mix(accent, vec3(1.0), 0.35) * halo * (0.5 + uBeatPulse * 0.8);

  // Upward waterfall trail via FBO feedback, scrolling the same pixels per frame on every aspect
  vec2 wfUv = clamp(vUv - shortSideToUv(vec2(0.0, 0.0035 + uSub * 0.002)), 0.002, 0.998);
  vec3 prev = texture(uPrevFrame, wfUv).rgb;
  col = mix(col, max(col, prev * 0.93), uFeedbackMix * 0.72);

  fragColor = vec4(max(col, vec3(0.0)), 1.0);
}
`,
  },
  {
    id: 'reaction_cymatics',
    name: 'Chladni Modal Plate',
    category: 'Cymatics & Reaction',
    description:
      'Standing-wave Chladni acoustic nodal geometry driven by harmonic ratios and reaction-diffusion feedback.',
    parameters: [
      { key: 'uBaseColor', label: 'Plate Carbon', type: 'color', defaultValue: [0.03, 0.07, 0.08] },
      { key: 'uAccentColor', label: 'Nodal Emerald', type: 'color', defaultValue: [0.06, 0.73, 0.51] },
      { key: 'uDisplacement', label: 'Resonance Gain', type: 'float', min: 0.1, max: 1.5, step: 0.01, defaultValue: 0.44, modulatable: true },
      { key: 'uComplexity', label: 'Modal Harmonic N', type: 'float', min: 0.1, max: 1.5, step: 0.01, defaultValue: 0.7, modulatable: true },
      { key: 'uSymmetry', label: 'Radial Coupling', type: 'float', min: 0, max: 1, step: 0.01, defaultValue: 0.75, modulatable: true },
      { key: 'uHueShift', label: 'Harmonic Tint', type: 'float', min: -0.5, max: 0.5, step: 0.01, defaultValue: 0.0, modulatable: true },
      { key: 'uFeedbackMix', label: 'Sand Inertia', type: 'float', min: 0, max: 0.97, step: 0.01, defaultValue: 0.86, modulatable: true },
    ],
    fragmentSource: `${COMMON_UBO_HEADER}
void main() {
  vec2 p = frameCoord(vUv);

  float r = length(p);
  float spec = sampleSpectrum(clamp(r * 0.65, 0.01, 0.99));

  // Chladni plate equation: a * sin(pi*n*x)*sin(pi*m*y) + b * sin(pi*m*x)*sin(pi*n*y) = 0
  float n = 2.0 + floor(uComplexity * 5.0) + uMid * 1.5;
  float m = 3.0 + floor(uSymmetry * 6.0) + uBass * 1.8;

  vec2 q = p * (1.25 + uDisplacement * 0.65 + uSub * 0.28);
  float c1 = cos(3.14159 * n * q.x) * cos(3.14159 * m * q.y);
  float c2 = cos(3.14159 * m * q.x) * cos(3.14159 * n * q.y);
  float modal = c1 - c2 * (0.75 + 0.25 * sin(uTime * 0.4 + uStereoWidth * 2.0));

  // Add radial standing wave harmonic
  float radialWave = sin(r * (12.0 + uHighMid * 10.0) - uTime * 2.0);
  modal = mix(modal, modal * 0.7 + radialWave * 0.35, uSymmetry * 0.5);

  float nodalLine = exp(-abs(modal) * (14.0 - uRms * 5.0));
  float fineLine = exp(-abs(modal) * 42.0);

  vec3 accent = shiftHue(uAccentColor, uHueShift + uAir * 0.06);
  vec3 warmNode = shiftHue(accent, -0.18);

  vec3 col = uBaseColor * (0.75 - 0.25 * r);
  col += accent * nodalLine * (0.42 + spec * 0.95 + uLowMid * 0.6);
  col += mix(warmNode, vec3(1.0), 0.5) * fineLine * (0.65 + uBeatPulse * 0.9 + uAir * 0.7);

  // Reaction-like Laplacian diffusion on previous frame
  vec2 texel = 1.5 / max(uResolution, vec2(1.0));
  vec3 prevC = texture(uPrevFrame, vUv).rgb;
  vec3 prevN = (
    texture(uPrevFrame, clamp(vUv + vec2(texel.x, 0.0), 0.002, 0.998)).rgb +
    texture(uPrevFrame, clamp(vUv - vec2(texel.x, 0.0), 0.002, 0.998)).rgb +
    texture(uPrevFrame, clamp(vUv + vec2(0.0, texel.y), 0.002, 0.998)).rgb +
    texture(uPrevFrame, clamp(vUv - vec2(0.0, texel.y), 0.002, 0.998)).rgb
  ) * 0.25;

  vec3 diffused = mix(prevC, prevN, 0.35);
  col = mix(col, max(col, diffused * 0.945), uFeedbackMix);

  fragColor = vec4(max(col, vec3(0.0)), 1.0);
}
`,
  },
  MONOLITH_GRID_SCENE,
  HARMONIC_FERROFLUID_SCENE,
  PHOSPHOR_VECTORFIELD_SCENE,
];

/**
 * Indexes the scene modules by registry ID and fails loudly at startup if the registry and the
 * modules disagree. A registered ID without a module used to render Obsidian Sub-Wave instead;
 * now that is a startup error, and every lookup below is total.
 */
function indexSceneModules(
  modules: readonly ShaderSceneModule[]
): Readonly<Record<ShaderSceneId, ShaderSceneModule>> {
  const byId: Partial<Record<ShaderSceneId, ShaderSceneModule>> = {};
  for (const scene of modules) {
    if (byId[scene.id]) {
      throw new Error(`Shader scene "${scene.id}" is defined more than once.`);
    }
    byId[scene.id] = scene;
  }
  const missing = SHADER_SCENE_IDS.filter((id) => !byId[id]);
  if (missing.length > 0) {
    throw new Error(
      `Shader scenes registered in src/shared/sceneRegistry.ts have no shader module: ${missing.join(', ')}.`
    );
  }
  return Object.freeze(byId as Record<ShaderSceneId, ShaderSceneModule>);
}

export const SHADER_SCENE_BY_ID = indexSceneModules(SCENE_MODULES);

/** Every scene, in registry order (the order of the scene selector and of precompilation). */
export const SHADER_SCENES: readonly ShaderSceneModule[] = SHADER_SCENE_IDS.map(
  (id) => SHADER_SCENE_BY_ID[id]
);

export const BLOOM_DOWNSAMPLE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uInputTex;
uniform vec2 uTexelSize;
uniform float uThreshold;

void main() {
  // Dual-Kawase 5-tap downsample with soft luminance threshold
  vec3 c = texture(uInputTex, vUv).rgb * 4.0;
  c += texture(uInputTex, vUv - uTexelSize).rgb;
  c += texture(uInputTex, vUv + uTexelSize).rgb;
  c += texture(uInputTex, vUv + vec2(uTexelSize.x, -uTexelSize.y)).rgb;
  c += texture(uInputTex, vUv - vec2(uTexelSize.x, -uTexelSize.y)).rgb;
  c *= 0.125;

  float luma = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float knee = smoothstep(uThreshold * 0.65, uThreshold + 0.35, luma);
  fragColor = vec4(c * knee, 1.0);
}
`;

export const BLOOM_UPSAMPLE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uInputTex;
uniform vec2 uTexelSize;

void main() {
  // Dual-Kawase 8-tap tent filter upsample
  vec3 sum = vec3(0.0);
  sum += texture(uInputTex, vUv + vec2(-uTexelSize.x * 2.0, 0.0)).rgb;
  sum += texture(uInputTex, vUv + vec2(-uTexelSize.x, uTexelSize.y)).rgb * 2.0;
  sum += texture(uInputTex, vUv + vec2(0.0, uTexelSize.y * 2.0)).rgb;
  sum += texture(uInputTex, vUv + vec2(uTexelSize.x, uTexelSize.y)).rgb * 2.0;
  sum += texture(uInputTex, vUv + vec2(uTexelSize.x * 2.0, 0.0)).rgb;
  sum += texture(uInputTex, vUv + vec2(uTexelSize.x, -uTexelSize.y)).rgb * 2.0;
  sum += texture(uInputTex, vUv + vec2(0.0, -uTexelSize.y * 2.0)).rgb;
  sum += texture(uInputTex, vUv + vec2(-uTexelSize.x, -uTexelSize.y)).rgb * 2.0;
  fragColor = vec4(sum / 12.0, 1.0);
}
`;

export const COMPOSITE_GRADING_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uSceneTex;
uniform sampler2D uBloomTex;
uniform vec2 uResolution;
uniform float uTime;
uniform float uBloomIntensity;
uniform float uChromaticAberration;
uniform float uGrainAmount;
uniform float uBeatPulse;
uniform float uStrobeLimiter;
// Color grade preset (index into COLOR_GRADE_IDS; 0 = none) and its blend amount 0..1
uniform int uColorGrade;
uniform float uGradeIntensity;
// Camera rig (cameraRig.ts): offset (frame heights), total zoom incl. overscan, roll (radians).
// uCameraActive = 0 samples the frame untouched, exactly as before the rig existed.
uniform float uCameraActive;
uniform vec4 uCamera;
// Shake motion over the last 1/60 s (frame heights): a short directional blur, scaled by uCameraShake
uniform vec2 uCameraBlur;
uniform float uCameraShake;
// Lens vignette 0..1, on top of the fixed studio vignette
uniform float uVignette;

// Output UV -> source UV through the camera. The overscan zoom keeps the result inside [0, 1].
vec2 cameraUv(vec2 uv, float aspect) {
  vec2 result = uv;
  if (uCameraActive > 0.5) {
    vec2 p = (uv - 0.5) * vec2(aspect, 1.0);
    float c = cos(uCamera.w);
    float s = sin(uCamera.w);
    p = vec2(c * p.x - s * p.y, s * p.x + c * p.y) / uCamera.z + uCamera.xy;
    result = p / vec2(aspect, 1.0) + 0.5;
  }
  return result;
}

vec3 sampleSceneCA(vec2 uv, vec2 caVec) {
  vec3 s;
  s.r = texture(uSceneTex, clamp(uv + caVec, 0.001, 0.999)).r;
  s.g = texture(uSceneTex, uv).g;
  s.b = texture(uSceneTex, clamp(uv - caVec, 0.001, 0.999)).b;
  return s;
}

float gradeLuma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

// Highlight roll-off: values above the knee approach 1.0 smoothly instead of clipping
vec3 softShoulder(vec3 c, float knee) {
  float range = 1.0 - knee;
  vec3 over = max(c - knee, 0.0);
  return min(c, vec3(knee)) + range * (1.0 - exp(-over / range));
}

// Display-referred grade of a [0, 1] image. Every preset runs the same steps with its own
// settings: black point, S-curve contrast, saturation of the source colour, then a
// luminance-preserving split tone (each pixel takes the hue of a shadow -> highlight colour ramp
// at its own luminance, blended in by toneAmount: 1 = full duotone / monochrome), then a soft
// highlight shoulder.
vec3 applyColorGrade(vec3 c, int id) {
  float black = 0.0;
  float contrast = 0.0;
  float saturation = 1.0;
  float toneAmount = 0.0;
  float knee = 1.0;
  vec3 shadowColor = vec3(1.0);
  vec3 highlightColor = vec3(1.0);

  if (id == 1) {
    // Obsidian Neon: crushed blacks, cool slate shadows, electric cyan-green highlights
    black = 0.05; contrast = 0.35; saturation = 1.15; toneAmount = 0.5; knee = 0.85;
    shadowColor = vec3(0.30, 0.40, 0.52);
    highlightColor = vec3(0.15, 1.0, 0.95);
  } else if (id == 2) {
    // Phosphor CRT: emerald monochrome phosphor, pale-green peaks with a soft roll-off
    black = 0.015; contrast = 0.25; saturation = 0.0; toneAmount = 1.0; knee = 0.8;
    shadowColor = vec3(0.10, 0.55, 0.22);
    highlightColor = vec3(0.75, 1.0, 0.80);
  } else if (id == 3) {
    // Amber Noir: hard contrast, warm gold highlights over deep charcoal shadows
    black = 0.03; contrast = 0.8; saturation = 0.7; toneAmount = 0.55; knee = 0.85;
    shadowColor = vec3(0.30, 0.30, 0.32);
    highlightColor = vec3(1.0, 0.72, 0.28);
  } else if (id == 4) {
    // Ultraviolet: indigo shadows with crisp violet-magenta highlights
    black = 0.025; contrast = 0.4; saturation = 1.1; toneAmount = 0.5; knee = 0.85;
    shadowColor = vec3(0.30, 0.20, 0.75);
    highlightColor = vec3(0.95, 0.45, 1.0);
  } else if (id == 5) {
    // Silver Halide: monochrome film curve with toe (S-curve) and shoulder compression
    black = 0.02; contrast = 0.7; saturation = 0.0; toneAmount = 1.0; knee = 0.82;
    shadowColor = vec3(1.0, 1.0, 1.0);
    highlightColor = vec3(1.0, 0.98, 0.94);
  } else if (id == 6) {
    // Cyber Crimson: cold obsidian shadows with red-orange peaks
    black = 0.04; contrast = 0.45; saturation = 1.05; toneAmount = 0.5; knee = 0.85;
    shadowColor = vec3(0.22, 0.30, 0.45);
    highlightColor = vec3(1.0, 0.32, 0.12);
  }
  // Any other id keeps the identity settings above, which return c unchanged. A single return
  // path: ANGLE's D3D11 backend warns (X4000) about early returns in this function.

  vec3 g = clamp((c - black) / (1.0 - black), 0.0, 1.0);
  g = mix(g, g * g * (3.0 - 2.0 * g), contrast);
  float l = gradeLuma(g);
  g = mix(vec3(l), g, saturation);
  vec3 ramp = mix(shadowColor, highlightColor, smoothstep(0.04, 0.7, l));
  vec3 toned = ramp * (l / max(gradeLuma(ramp), 0.001));
  g = mix(g, toned, toneAmount);
  if (knee < 1.0) g = softShoulder(g, knee);
  return clamp(g, 0.0, 1.0);
}

// ACES Filmic Tone Mapping Curve (Narkowicz)
vec3 acesFilm(vec3 x) {
  float a = 2.51;
  float b = 0.03;
  float c = 2.43;
  float d = 0.59;
  float e = 0.14;
  return clamp((x * (a * x + b)) / (x * (c * x + d) + e), 0.0, 1.0);
}

// Interleaved Gradient Noise (Jimenez) to eliminate 8-bit dark gradient banding
float ign(vec2 pixel) {
  vec3 magic = vec3(0.06711056, 0.00583715, 52.9829189);
  return fract(magic.z * fract(dot(pixel, magic.xy)));
}

void main() {
  // Vignette and chromatic aberration are lens effects measured in UV on purpose: like a real
  // sensor crop they follow the frame edges, so 9:16 and 1:1 exports darken their own corners
  vec2 centered = vUv - 0.5;
  float radial = dot(centered, centered);

  // Subtle radial chromatic aberration scaled by beat pulse
  float caOffset = uChromaticAberration * (0.004 + uBeatPulse * 0.009) * radial * 2.2;
  vec2 caVec = centered * caOffset;

  float aspect = uResolution.x / max(uResolution.y, 1.0);
  vec2 uv = cameraUv(vUv, aspect);
  vec3 scene;
  vec3 bloom;
  vec2 blur = uCameraBlur * uCameraShake / vec2(aspect, 1.0);
  if (uCameraActive > 0.5 && dot(blur, blur) > 1e-12) {
    // Four taps across the last frame's shake motion (inside the overscan margin)
    scene = 0.25 * (sampleSceneCA(uv - 1.5 * blur, caVec) + sampleSceneCA(uv - 0.5 * blur, caVec)
      + sampleSceneCA(uv + 0.5 * blur, caVec) + sampleSceneCA(uv + 1.5 * blur, caVec));
    bloom = 0.5 * (texture(uBloomTex, uv - 0.75 * blur).rgb + texture(uBloomTex, uv + 0.75 * blur).rgb);
  } else {
    scene = sampleSceneCA(uv, caVec);
    bloom = texture(uBloomTex, uv).rgb;
  }
  vec3 hdr = scene + bloom * uBloomIntensity;

  // Accessibility Strobe Limiter: compress harsh peak luminance spikes
  if (uStrobeLimiter > 0.5) {
    float luma = dot(hdr, vec3(0.2126, 0.7152, 0.0722));
    if (luma > 0.58) {
      hdr *= (0.58 + (luma - 0.58) * 0.25) / max(luma, 0.0001);
    }
  }

  vec3 mapped = acesFilm(hdr);
  // Gamma 2.2 sRGB curve
  mapped = pow(mapped, vec3(1.0 / 2.2));

  // Studio vignette, then the adjustable lens vignette (falls off towards the frame corners)
  mapped *= 1.0 - radial * 0.28;
  if (uVignette > 0.0) {
    mapped *= 1.0 - clamp(uVignette, 0.0, 1.0) * 0.85 * smoothstep(0.06, 1.0, radial * 2.0);
  }

  // Color grade: after bloom, tone mapping and vignette; before grain, so the dither is never
  // stretched by the grade's contrast. The branding overlay is drawn after this pass, ungraded.
  if (uColorGrade > 0 && uGradeIntensity > 0.0) {
    vec3 graded = applyColorGrade(clamp(mapped, 0.0, 1.0), uColorGrade);
    mapped = mix(mapped, graded, clamp(uGradeIntensity, 0.0, 1.0));
  }

  // Analog film grain + anti-banding dither
  float noise = ign(gl_FragCoord.xy + fract(uTime * 17.3) * 100.0) - 0.5;
  mapped += noise * (uGrainAmount + 0.006);

  fragColor = vec4(clamp(mapped, 0.0, 1.0), 1.0);
}
`;

/**
 * Seamless-loop crossfade of two finished (graded) frames: the clip's tail and the lead-in that
 * precedes its first frame. Both inputs are already display-referred, so this is a plain mix.
 */
export const LOOP_BLEND_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uMainTex;
uniform sampler2D uLeadTex;
uniform float uMix;

void main() {
  vec3 mainColor = texture(uMainTex, vUv).rgb;
  vec3 leadColor = texture(uLeadTex, vUv).rgb;
  fragColor = vec4(mix(mainColor, leadColor, uMix), 1.0);
}
`;

/**
 * Timeline scene transition (before bloom, so both scenes share one bloom and grade).
 * uStyle: 0 crossfade, 1 flash-bloom (an HDR flash peaking mid-fade, which the bloom then
 * flares), 2 glitch-tear (scanline bands switch scenes in a hashed order and tear sideways).
 * Everything is a function of the fade progress, so live and offline frames match.
 */
export const TIMELINE_TRANSITION_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uMainTex;
uniform sampler2D uLeadTex;
uniform float uMix;
uniform float uProgress;
uniform int uStyle;
uniform float uFlash;

// Integer hash (no sin): identical on every GPU
float hash1(float n) {
  uint x = uint(max(n, 0.0)) * 747796405u + 2891336453u;
  x = ((x >> ((x >> 28u) + 4u)) ^ x) * 277803737u;
  x = (x >> 22u) ^ x;
  return float(x) / 4294967295.0;
}

void main() {
  vec3 color;
  if (uStyle == 1) {
    // Hold the outgoing scene, cut under the flash, then hold the incoming one
    float w = smoothstep(0.38, 0.62, uProgress);
    color = mix(texture(uMainTex, vUv).rgb, texture(uLeadTex, vUv).rgb, w);
    // Highlight-led flare: brights push into bloom, blacks only lift slightly (no flat white frame)
    float luma = dot(color, vec3(0.2126, 0.7152, 0.0722));
    color = color * (1.0 + 1.6 * uFlash) + vec3(1.0, 0.96, 0.9) * uFlash * (0.12 + 0.6 * luma);
  } else if (uStyle == 2) {
    const float ROWS = 28.0;
    float band = floor(vUv.y * ROWS);
    // Re-roll the band layout 14 times over the fade
    float step = floor(uProgress * 14.0);
    float order = hash1(band * 131.0 + 7.0);
    float jitter = hash1(band * 17.0 + step * 389.0 + 3.0);
    bool incoming = order < uMix;
    float tear = (jitter - 0.5) * 0.14 * sin(3.14159265 * uProgress);
    float split = 0.006 * sin(3.14159265 * uProgress);
    vec2 uvA = vec2(vUv.x + tear, vUv.y);
    vec2 uvB = vec2(vUv.x - 0.6 * tear, vUv.y);
    vec2 suv = incoming ? uvB : uvA;
    suv.x = clamp(suv.x, 0.001, 0.999);
    if (incoming) {
      color = vec3(texture(uLeadTex, vec2(clamp(suv.x + split, 0.001, 0.999), suv.y)).r,
                   texture(uLeadTex, suv).g,
                   texture(uLeadTex, vec2(clamp(suv.x - split, 0.001, 0.999), suv.y)).b);
    } else {
      color = vec3(texture(uMainTex, vec2(clamp(suv.x + split, 0.001, 0.999), suv.y)).r,
                   texture(uMainTex, suv).g,
                   texture(uMainTex, vec2(clamp(suv.x - split, 0.001, 0.999), suv.y)).b);
    }
  } else {
    color = mix(texture(uMainTex, vUv).rgb, texture(uLeadTex, vUv).rgb, uMix);
  }
  fragColor = vec4(color, 1.0);
}
`;

/**
 * Branding / HUD overlay: the overlay texture holds premultiplied RGBA (uploaded from a 2D canvas
 * with UNPACK_PREMULTIPLY_ALPHA_WEBGL), drawn with blendFunc(ONE, ONE_MINUS_SRC_ALPHA) so
 * anti-aliased text and logo edges have no dark fringes. Canvas row 0 is the top of the frame,
 * so v is flipped.
 */
export const OVERLAY_FRAGMENT = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uOverlayTex;

void main() {
  fragColor = texture(uOverlayTex, vec2(vUv.x, 1.0 - vUv.y));
}
`;
