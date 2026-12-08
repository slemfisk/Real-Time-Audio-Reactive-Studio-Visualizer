/**
 * GLSL shared by every scene fragment shader: the std140 audio UBO, the audio and feedback
 * samplers, the common material uniforms and the aspect-safe frame helpers.
 *
 * Lives in its own module so scene files in ./scenes can import it without an import cycle
 * through shaders.ts, which imports those scene files.
 */
export const COMMON_UBO_HEADER = `#version 300 es
precision highp float;

in vec2 vUv;
out vec4 fragColor;

layout(std140) uniform StudioAudioUBO {
  float uTime;          // offset 0
  float uDeltaTime;     // offset 4
  vec2  uResolution;    // offset 8
  float uSub;           // offset 16
  float uBass;          // offset 20
  float uLowMid;        // offset 24
  float uMid;           // offset 28
  float uHighMid;       // offset 32
  float uAir;           // offset 36
  float uRms;           // offset 40
  float uPeak;          // offset 44
  float uBeatPulse;     // offset 48
  float uStereoWidth;   // offset 52
};

uniform sampler2D uAudioTex;   // Row 0 (y=0.25): FFT Spectrum, Row 1 (y=0.75): Waveform
uniform sampler2D uPrevFrame;  // Ping-pong FBO previous frame

uniform vec3  uBaseColor;
uniform vec3  uAccentColor;
uniform float uDisplacement;
uniform float uComplexity;
uniform float uSymmetry;
uniform float uHueShift;
uniform float uFeedbackMix;

vec3 shiftHue(vec3 col, float shift) {
  const vec3 k = vec3(0.57735, 0.57735, 0.57735);
  float cosAngle = cos(shift * 6.2831853);
  return vec3(col * cosAngle + cross(k, col) * sin(shift * 6.2831853) + k * dot(k, col) * (1.0 - cosAngle));
}

float sampleSpectrum(float x) {
  return texture(uAudioTex, vec2(clamp(x, 0.002, 0.998), 0.25)).r;
}

float sampleWaveform(float x) {
  return texture(uAudioTex, vec2(clamp(x, 0.002, 0.998), 0.75)).r * 2.0 - 1.0;
}

// Aspect-safe frame coordinates: one unit is half the frame's SHORT side, so the unit circle
// always fits. 16:9 spans x +-1.78 / y +-1, 9:16 spans x +-1 / y +-1.78, 1:1 spans +-1 on both.
// Circles stay round and centred geometry never clips, whatever the export preset. On landscape
// this equals the old height-normalised (uResolution.x / uResolution.y, 1.0) scale exactly.
vec2 frameAspect() {
  return uResolution / max(1.0, min(uResolution.x, uResolution.y));
}

vec2 frameCoord(vec2 uv) {
  return (uv * 2.0 - 1.0) * frameAspect();
}

// Turns an offset measured in fractions of the frame's short side into a UV offset, so feedback
// moves the same number of pixels across and down, on every aspect. Vertical offsets on a
// landscape frame are unchanged.
vec2 shortSideToUv(vec2 offset) {
  return offset / frameAspect();
}
`;
