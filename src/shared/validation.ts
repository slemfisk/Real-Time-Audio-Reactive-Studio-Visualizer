import { z } from 'zod';
import { SHADER_SCENE_IDS } from './sceneRegistry';

export const DspConfigSchema = z.object({
  fftSize: z.union([z.literal(1024), z.literal(2048), z.literal(4096)]),
  attackMs: z.number().min(1).max(500),
  releaseMs: z.number().min(10).max(2000),
  inputGainDb: z.number().min(-24).max(24),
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
  'uStereoWidth',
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

export const PostProcessSchema = z.object({
  bloomIntensity: z.number().min(0).max(2),
  bloomThreshold: z.number().min(0).max(1),
  chromaticAberration: z.number().min(0).max(1),
  grainAmount: z.number().min(0).max(0.4),
  feedbackDecay: z.number().min(0).max(0.99),
  strobeLimiter: z.boolean(),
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
