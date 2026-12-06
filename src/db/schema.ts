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

export interface DspConfigRecord {
  fftSize: 1024 | 2048 | 4096;
  attackMs: number;
  releaseMs: number;
  inputGainDb: number;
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
    | 'uStereoWidth'
    | 'lfoSine'
    | 'lfoSaw';
  target: string;
  amount: number;
  curve: 'linear' | 'exp' | 'log' | 'gate';
  sensitivity: number;
}

export interface PostProcessConfigRecord {
  bloomIntensity: number;
  bloomThreshold: number;
  chromaticAberration: number;
  grainAmount: number;
  feedbackDecay: number;
  strobeLimiter: boolean;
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
  shaderId: text('shader_id').notNull(),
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
