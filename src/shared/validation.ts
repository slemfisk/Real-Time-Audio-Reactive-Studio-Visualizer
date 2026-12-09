import { z } from 'zod';
import { SHADER_SCENE_IDS } from './sceneRegistry';
import {
  COLOR_GRADE_IDS,
  OVERLAY_ANCHORS,
  OVERLAY_OPACITY_MAX,
  OVERLAY_OPACITY_MIN,
  OVERLAY_SCALE_MAX,
  OVERLAY_SCALE_MIN,
  OVERLAY_TEXT_MAX_LENGTH,
} from './postFx';
import { CAMERA_MODES } from '../webgl/cameraRig';
import {
  CUE_FADE_MAX_SEC,
  CUE_TRANSITIONS,
  KEYFRAME_BAR_STEP,
  TIMELINE_MACRO_IDS,
  TIMELINE_MAX_BAR,
  TIMELINE_MAX_CUES,
  TIMELINE_MAX_KEYFRAMES,
} from './timeline';
import {
  CROSSOVER_COUNT,
  CROSSOVER_MAX_HZ,
  CROSSOVER_MIN_HZ,
  TRANSIENT_ATTACK_RANGE,
  TRANSIENT_RELEASE_RANGE,
  TRANSIENT_THRESHOLD_RANGE,
} from './dspConfig';

export const DspConfigSchema = z.object({
  fftSize: z.union([z.literal(1024), z.literal(2048), z.literal(4096)]),
  attackMs: z.number().min(1).max(500),
  releaseMs: z.number().min(10).max(2000),
  inputGainDb: z.number().min(-24).max(24),
  // Optional so clients from before editable crossovers / the transient detector can still save
  crossoversHz: z
    .array(z.number().min(CROSSOVER_MIN_HZ).max(CROSSOVER_MAX_HZ))
    .length(CROSSOVER_COUNT)
    .refine((xs) => xs.every((v, i) => i === 0 || v > xs[i - 1]), {
      message: 'Crossover frequencies must be strictly ascending',
    })
    .optional(),
  transientAttackMs: z.number().min(TRANSIENT_ATTACK_RANGE[0]).max(TRANSIENT_ATTACK_RANGE[1]).optional(),
  transientReleaseMs: z.number().min(TRANSIENT_RELEASE_RANGE[0]).max(TRANSIENT_RELEASE_RANGE[1]).optional(),
  transientThreshold: z
    .number()
    .min(TRANSIENT_THRESHOLD_RANGE[0])
    .max(TRANSIENT_THRESHOLD_RANGE[1])
    .optional(),
});

export const ModulationSourceSchema = z.enum([
  'uSub',
  'uBass',
  'uLowMid',
  'uMid',
  'uHighMid',
  'uAir',
  'uRms',
  'uPeak',
  'uBeatPulse',
  'uTransient',
  'uStereoWidth',
  'stemDrums',
  'stemBass',
  'stemVocals',
  'stemOther',
  'lfoSine',
  'lfoSaw',
]);

export const ModulationCurveSchema = z.enum(['linear', 'exp', 'log', 'gate']);

export const ModulationRouteSchema = z.object({
  id: z.string().min(1).max(64),
  source: ModulationSourceSchema,
  target: z.string().min(1).max(64),
  amount: z.number().min(-1).max(1),
  curve: ModulationCurveSchema,
  sensitivity: z.number().min(0.1).max(4),
});

// Overlay metadata only: the logo image is never sent to or stored by the server
export const OverlayConfigSchema = z.object({
  enabled: z.boolean(),
  exportOnly: z.boolean().optional().default(false),
  title: z.string().max(OVERLAY_TEXT_MAX_LENGTH),
  artist: z.string().max(OVERLAY_TEXT_MAX_LENGTH),
  showHud: z.boolean(),
  anchor: z.enum(OVERLAY_ANCHORS),
  opacity: z.number().min(OVERLAY_OPACITY_MIN).max(OVERLAY_OPACITY_MAX),
  scale: z.number().min(OVERLAY_SCALE_MIN).max(OVERLAY_SCALE_MAX),
});

const SceneCueSchema = z.object({
  id: z.string().min(1).max(64),
  bar: z.number().int().min(1).max(TIMELINE_MAX_BAR),
  sceneId: z.enum(SHADER_SCENE_IDS),
  fadeSec: z.number().min(0).max(CUE_FADE_MAX_SEC),
  // Optional so clients from before transition styles can still save
  transition: z.enum(CUE_TRANSITIONS).optional().default('crossfade'),
});

const MacroKeyframeSchema = z.object({
  id: z.string().min(1).max(64),
  bar: z
    .number()
    .min(1)
    .max(TIMELINE_MAX_BAR)
    .refine((b) => Math.abs(b / KEYFRAME_BAR_STEP - Math.round(b / KEYFRAME_BAR_STEP)) < 1e-6, {
      message: 'Keyframes sit on beats (quarter-bar steps)',
    }),
  // Range per macro is enforced by normalizeTimeline on load; this bounds every macro
  value: z.number().min(0).max(2),
  curve: z.enum(['linear', 'smooth']),
});

export const TimelineSchema = z.object({
  enabled: z.boolean(),
  cues: z.array(SceneCueSchema).max(TIMELINE_MAX_CUES),
  lanes: z
    .array(
      z.object({
        macro: z.enum(TIMELINE_MACRO_IDS),
        keyframes: z.array(MacroKeyframeSchema).max(TIMELINE_MAX_KEYFRAMES),
      })
    )
    .max(TIMELINE_MACRO_IDS.length),
});

export const PostProcessSchema = z.object({
  bloomIntensity: z.number().min(0).max(2),
  bloomThreshold: z.number().min(0).max(1),
  chromaticAberration: z.number().min(0).max(1),
  grainAmount: z.number().min(0).max(0.4),
  feedbackDecay: z.number().min(0).max(0.99),
  strobeLimiter: z.boolean(),
  // Optional so clients from before grading / overlays can still save
  colorGrade: z.enum(COLOR_GRADE_IDS).optional().default('none'),
  gradeIntensity: z.number().min(0).max(1).optional().default(1),
  overlay: OverlayConfigSchema.optional(),
  timeline: TimelineSchema.optional(),
  camera: z
    .object({
      mode: z.enum(CAMERA_MODES),
      intensity: z.number().min(0).max(1),
      shake: z.number().min(0).max(1),
    })
    .optional(),
  vignette: z.number().min(0).max(1).optional(),
});

export const UniformValueSchema = z.union([
  z.number(),
  z.array(z.number()).min(2).max(4),
]);

export const CreatePresetPayloadSchema = z.object({
  name: z.string().trim().min(2).max(64),
  description: z.string().trim().max(240).optional().default(''),
  // Only scenes the renderer can compile can be saved, forked or shared via /p/:slug
  shaderId: z.enum(SHADER_SCENE_IDS),
  version: z.string().default('1.0'),
  dspConfig: DspConfigSchema,
  uniforms: z.record(z.string(), UniformValueSchema),
  modulations: z.array(ModulationRouteSchema).max(24),
  postProcess: PostProcessSchema,
  thumbnailDataUrl: z
    .string()
    .max(350_000)
    .refine(
      (val) => !val || val.startsWith('data:image/jpeg;base64,') || val.startsWith('data:image/webp;base64,') || val.startsWith('data:image/png;base64,'),
      { message: 'Thumbnail must be a valid base64 image data URL' }
    )
    .optional(),
  isPublic: z.boolean().optional().default(true),
  forkedFromSlug: z.string().max(64).optional(),
});

export type CreatePresetPayload = z.infer<typeof CreatePresetPayloadSchema>;
