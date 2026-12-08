import type { ShaderSceneModule } from '../../types/studio';
import { COMMON_UBO_HEADER } from '../shaderCommon';

/**
 * Phosphor Vectorfield: a round studio vector scope.
 *
 * - The time-domain waveform drives the central polar vector trace.
 * - Two polar Lissajous rosettes (frequency ratios 3:2 and 5:3) breathe with the low, mid and
 *   high bands.
 * - Three harmonic rings and a ring of spectrum bars follow the FFT, and each band's energy
 *   advances its ring's phase rotation.
 * - Peak onsets fire controlled HDR flares that the bloom chain picks up. They are clamped
 *   and follow the renderer's strobe limiter, which caps uBeatPulse.
 * - The ping-pong FBO decays like a P31 phosphor, with red and blue fading faster than green.
 *
 * Every line is antialiased from fwidth() of its own field, so traces stay one to two pixels
 * sharp at any export size. The scope is laid out in short-side frame units and its outer
 * bezel stays inside 0.97 of the short side, even at the largest Geometry Scale. So 9:16 and
 * 1:1 frames show the whole scope, round, with nothing clipped.
 */
export const PHOSPHOR_VECTORFIELD_SCENE: ShaderSceneModule = {
  id: 'phosphor_vectorfield',
  name: 'Phosphor Vectorfield',
  category: 'Studio Oscilloscope · Mastering',
  description:
    'Antialiased polar waveform trace, Lissajous rosettes and FFT harmonic rings on a phosphor vector scope. Peaks fire controlled HDR flares, the feedback buffer holds the afterglow.',
  parameters: [
    { key: 'uBaseColor', label: 'Tube Black', type: 'color', defaultValue: [0.01, 0.025, 0.018] },
    { key: 'uAccentColor', label: 'Phosphor', type: 'color', defaultValue: [0.22, 1.0, 0.45] },
    { key: 'uGeometryScale', label: 'Geometry Scale', type: 'float', min: 0.6, max: 1.1, step: 0.01, defaultValue: 1.0, modulatable: true },
    { key: 'uFeedbackMix', label: 'Feedback Decay', type: 'float', min: 0, max: 0.97, step: 0.01, defaultValue: 0.8, modulatable: true },
    { key: 'uChromaShift', label: 'Chromatic Shift', type: 'float', min: 0, max: 1, step: 0.01, defaultValue: 0.2, modulatable: true },
    { key: 'uReactivityGain', label: 'Reactivity Gain', type: 'float', min: 0, max: 2, step: 0.01, defaultValue: 1.0, modulatable: true },
  ],
  fragmentSource: `${COMMON_UBO_HEADER}
uniform float uGeometryScale;
uniform float uChromaShift;
uniform float uReactivityGain;

const float PI = 3.14159265;
const float TAU = 6.2831853;

float wrapAngle(float a) {
  return a - TAU * floor((a + PI) / TAU);
}

// Beam profile across a signed distance f: a core of half-width w, antialiased over aa
float beamCore(float f, float w, float aa) {
  return 1.0 - smoothstep(w, w + aa, abs(f));
}

// The same beam with CRT misconvergence: the red and blue guns land 'shift' either side of green
vec3 beamRGB(float f, float w, float aa, float shift) {
  return vec3(beamCore(f + shift, w, aa), beamCore(f, w, aa), beamCore(f - shift, w, aa));
}

// Glow around a trace, from its plain radial offset: an exponential, so halos stay local and
// do not pile up into a haze where several traces cross
float beamHalo(float f, float spread) {
  return exp(-abs(f) / spread);
}

// Rescales a field by its own screen-space gradient (from fwidth), so f / |grad f| reads as a
// distance in composition units and lines keep their pixel width where the curve is steep. The
// ratio is capped: near the centre a waveform swings through many texels per pixel, and an
// uncapped ratio would pull far-away pixels onto the line as radial spokes.
float toDistance(float f, float px) {
  return f / clamp(fwidth(f) / px, 1.0, 8.0);
}

// Polar Lissajous rosette r = R (1 + m cos(k th + phase)) with k = num/turns. The curve closes
// after 'turns' revolutions, so a pixel at angle th lies near the branches th + 2 pi j. Returns
// the signed distance to the nearest branch, with the polar slope divided out analytically.
// (fwidth of this field would spike where the nearest branch switches, drawing a false circle.)
float rosetteField(float r, float theta, float R, float m, float k, float phase, float turns) {
  float best = 1e3;
  for (int j = 0; j < 3; j++) {
    float th = theta + TAU * float(j);
    float a = k * th + phase;
    float rc = R * (1.0 + m * cos(a));
    float slope = -R * m * k * sin(a) / max(r, 0.02);
    float fj = (r - rc) / sqrt(1.0 + slope * slope);
    float closer = step(abs(fj), abs(best)) * step(float(j) + 0.5, turns);
    best = mix(best, fj, closer);
  }
  return best;
}

// A harmonic ring: a circle displaced by a slice of the spectrum, turned by its band's energy.
// The angle is mirrored (0 -> 1 -> 0 around the circle) so the ring has no seam.
float ringField(float r, float theta, float baseR, float bandLo, float bandHi, float spin, float depth) {
  float a = abs(wrapAngle(theta + spin)) / PI;
  return r - (baseR + sampleSpectrum(mix(bandLo, bandHi, a)) * depth);
}

void main() {
  float gain = uReactivityGain;
  float gainC = clamp(gain, 0.0, 2.0);
  vec2 q = frameCoord(vUv) / uGeometryScale;
  float r = length(q);
  float theta = atan(q.y + 1e-7, q.x);
  float px = fwidth(r);   // about one pixel in composition units

  float bLow = sampleSpectrum(0.03);
  float bMid = sampleSpectrum(0.16);
  float bHigh = sampleSpectrum(0.42);

  // Central vector trace: the time-domain waveform wrapped round a circle, mirrored so it closes
  float traceSpin = uTime * 0.11 + clamp(uLowMid, 0.0, 1.5) * 0.7 * gain;
  float traceA = abs(wrapAngle(theta + traceSpin)) / PI;
  float wave = sampleWaveform(0.03 + traceA * 0.94);
  float traceR = 0.2 + wave * (0.07 + 0.09 * clamp(uRms * gain * 2.0, 0.0, 1.5));
  float fTrace = r - traceR;
  float dTrace = toDistance(fTrace, px);

  // Polar Lissajous rosettes, 3:2 and 5:3
  float dRoseA = rosetteField(r, theta, 0.36, 0.1 + clamp(bLow * gain, 0.0, 1.5) * 0.14, 1.5,
    uTime * 0.23 + bMid * 1.3 * gain, 2.0);
  float dRoseB = rosetteField(r, theta, 0.3, 0.08 + clamp(bHigh * gain, 0.0, 1.5) * 0.12, 5.0 / 3.0,
    -uTime * 0.17 - bHigh * 1.1 * gain, 3.0);

  // Outer harmonic rings, each in its own lane, phase-rotated by its band
  float fRing1 = ringField(r, theta, 0.54, 0.02, 0.22, uTime * 0.07 + bLow * 1.6 * gain, 0.03 * gainC);
  float fRing2 = ringField(r, theta, 0.61, 0.12, 0.45, -uTime * 0.05 - bMid * 1.6 * gain, 0.0275 * gainC);
  float fRing3 = ringField(r, theta, 0.67, 0.3, 0.9, uTime * 0.09 + bHigh * 1.6 * gain, 0.025 * gainC);
  float dRing1 = toDistance(fRing1, px);
  float dRing2 = toDistance(fRing2, px);
  float dRing3 = toDistance(fRing3, px);

  // Spectrum bar ring: 72 bars per half turn, mirrored, rotated by the low band
  float barA = abs(wrapAngle(theta + uTime * 0.02 + bLow * 0.8 * gain)) / PI;
  float barX = barA * 72.0;
  float barCell = floor(barX);
  float barSpec = clamp(textureLod(uAudioTex, vec2((barCell + 0.5) / 72.0 * 0.9 + 0.02, 0.25), 0.0).r * gain, 0.0, 1.0);
  float barFx = fract(barX);
  float aaX = fwidth(barX);
  float barMaskX = smoothstep(0.18 - aaX, 0.18 + aaX, barFx) * (1.0 - smoothstep(0.82 - aaX, 0.82 + aaX, barFx));
  float barTop = 0.751 + barSpec * 0.104;
  float barMaskR = smoothstep(0.745 - px, 0.745 + px, r) * (1.0 - smoothstep(barTop - px, barTop + px, r));
  float bars = barMaskX * barMaskR;
  float barHeat = clamp((r - 0.745) / 0.11, 0.0, 1.0);

  // Graticule: major lines every 0.5, minor 0.1 ticks along the axes, inside the round face
  vec2 aaG = fwidth(q);
  vec2 gMajor = abs(fract(q * 2.0 + 0.5) - 0.5) * 0.5;
  vec2 gMinor = abs(fract(q * 10.0 + 0.5) - 0.5) * 0.1;
  float majorLine = max(beamCore(gMajor.x, 0.0, aaG.x), beamCore(gMajor.y, 0.0, aaG.y));
  float minorLine = max(beamCore(gMinor.x, 0.0, aaG.x) * beamCore(q.y, 0.012, aaG.y),
                        beamCore(gMinor.y, 0.0, aaG.y) * beamCore(q.x, 0.012, aaG.x));
  float face = 1.0 - smoothstep(0.86, 0.86 + px, r);
  float graticule = (majorLine * 0.5 + minorLine * 0.6) * face;
  float bezel = beamCore(r - 0.885, 0.3 * px, px);

  // Peak flares: onset times peak level, clamped; the strobe limiter caps uBeatPulse upstream
  float flare = clamp(uBeatPulse * (0.45 + 0.55 * clamp(uPeak, 0.0, 1.0)) * gain, 0.0, 1.25);
  float beamGain = 1.0 + flare * 1.6;

  vec3 phosphor = uAccentColor;
  vec3 hot = mix(phosphor, vec3(1.0), 0.6);   // the beam core runs hotter than its halo
  vec3 ringTint = shiftHue(phosphor, uChromaShift * 0.18);
  float shift = uChromaShift * 2.5 * px;
  float w = 0.55 * px;

  vec3 col = uBaseColor * (0.55 + 0.45 * exp(-r * r * 1.5));
  col += phosphor * (graticule * 0.06 + bezel * 0.12);

  col += (hot * beamRGB(dTrace, w, px, shift) * 1.6 + phosphor * beamHalo(fTrace, 0.006) * 0.16) * beamGain;
  col += (hot * beamRGB(dRoseA, w * 0.8, px, shift) * 0.9 + phosphor * beamHalo(dRoseA, 0.005) * 0.1) * beamGain;
  col += (hot * beamRGB(dRoseB, w * 0.8, px, shift) * 0.75 + phosphor * beamHalo(dRoseB, 0.005) * 0.08) * beamGain;

  col += ringTint * (beamRGB(dRing1, w * 0.8, px, shift) * 0.85 + beamHalo(fRing1, 0.004) * 0.08);
  col += ringTint * (beamRGB(dRing2, w * 0.8, px, shift) * 0.75 + beamHalo(fRing2, 0.004) * 0.07);
  col += ringTint * (beamRGB(dRing3, w * 0.8, px, shift) * 0.65 + beamHalo(fRing3, 0.004) * 0.06);
  col += mix(phosphor * 0.6, hot * 1.4, barHeat) * bars;

  // Flare: an anamorphic streak and a hot core at the centre, both well inside the frame
  float streak = exp(-abs(q.y) * 38.0) * exp(-abs(q.x) * 2.6);
  float core = exp(-r * 9.0);
  col += hot * flare * (streak * 1.4 + core * 1.2);

  // Phosphor persistence. Red and blue are read zoomed slightly apart (a uniform zoom about the
  // centre, so the same pixels on every aspect) and decay faster than green, like a P31 tube.
  vec2 c = vUv - 0.5;
  float conv = uChromaShift * 0.0018;
  vec3 prev = vec3(
    texture(uPrevFrame, 0.5 + c * (1.0 - conv)).r,
    texture(uPrevFrame, vUv).g,
    texture(uPrevFrame, 0.5 + c * (1.0 + conv)).b
  );
  col = max(col, prev * clamp(uFeedbackMix, 0.0, 0.97) * vec3(0.9, 1.0, 0.88));

  fragColor = vec4(max(col, vec3(0.0)), 1.0);
}
`,
};
