import { relations } from 'drizzle-orm';
import {
  boolean,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import type { ShaderSceneId } from '../shared/sceneRegistry';
import type { CameraConfig, ColorGradeId, OverlayAnchor, TimelineConfig } from '../types/studio';

export interface DspConfigRecord {
  fftSize: 1024 | 2048 | 4096;
  attackMs: number;
  releaseMs: number;
  inputGainDb: number;
  /** Missing from rows saved before crossovers / the transient detector; the client fills them in. */
  crossoversHz?: number[];
  transientAttackMs?: number;
  transientReleaseMs?: number;
  transientThreshold?: number;
}

export interface ModulationRouteRecord {
  id: string;
  source:
    | 'uSub'
    | 'uBass'
    | 'uLowMid'
    | 'uMid'
    | 'uHighMid'
    | 'uAir'
    | 'uRms'
    | 'uPeak'
    | 'uBeatPulse'
    | 'uTransient'
    | 'uStereoWidth'
    | 'stemDrums'
    | 'stemBass'
    | 'stemVocals'
    | 'stemOther'
    | 'lfoSine'
    | 'lfoSaw';
  target: string;
  amount: number;
  curve: 'linear' | 'exp' | 'log' | 'gate';
  sensitivity: number;
}

export interface OverlayConfigRecord {
  enabled: boolean;
  exportOnly: boolean;
  title: string;
  artist: string;
  showHud: boolean;
  anchor: OverlayAnchor;
  opacity: number;
  scale: number;
}

/**
 * Stored in the post_process jsonb column, so grading and overlay settings need no migration.
 * The three newer keys are missing from rows saved before they existed; the client fills them
 * in (normalizePostProcess). Uploaded logo images are never stored, only this metadata.
 */
export interface PostProcessConfigRecord {
  bloomIntensity: number;
  bloomThreshold: number;
  chromaticAberration: number;
  grainAmount: number;
  feedbackDecay: number;
  strobeLimiter: boolean;
  colorGrade?: ColorGradeId;
  gradeIntensity?: number;
  overlay?: OverlayConfigRecord;
  /** Scene cues and macro keyframes (bar numbers only); missing from older rows. */
  timeline?: TimelineConfig;
  /** Camera rig and lens vignette (Milestone 8); missing from older rows. */
  camera?: CameraConfig;
  vignette?: number;
}

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name'),
  photoUrl: text('photo_url'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const presets = pgTable('presets', {
  id: serial('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  userUid: text('user_uid')
    .references(() => users.uid)
    .notNull(),
  authorName: text('author_name').notNull(),
  name: text('name').notNull(),
  description: text('description'),
  // Plain text in PostgreSQL (no migration needed); typed as a registered scene ID in code
  shaderId: text('shader_id').$type<ShaderSceneId>().notNull(),
  version: text('version').notNull().default('1.0'),
  dspConfig: jsonb('dsp_config').$type<DspConfigRecord>().notNull(),
  uniforms: jsonb('uniforms').$type<Record<string, number | number[]>>().notNull(),
  modulations: jsonb('modulations').$type<ModulationRouteRecord[]>().notNull(),
  postProcess: jsonb('post_process').$type<PostProcessConfigRecord>().notNull(),
  thumbnailDataUrl: text('thumbnail_data_url'),
  forkedFromSlug: text('forked_from_slug'),
  forkCount: integer('fork_count').notNull().default(0),
  isPublic: boolean('is_public').notNull().default(true),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const usersRelations = relations(users, ({ many }) => ({
  presets: many(presets),
}));

export const presetsRelations = relations(presets, ({ one }) => ({
  author: one(users, {
    fields: [presets.userUid],
    references: [users.uid],
  }),
}));
