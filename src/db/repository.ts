import { desc, eq, and, sql } from 'drizzle-orm';
import { db } from './index.ts';
import { presets, users } from './schema.ts';
import type { CreatePresetPayload } from '../shared/validation.ts';

function generateSlug(name: string): string {
  const clean = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${clean || 'patch'}-${suffix}`;
}

export async function getOrCreateUser(
  uid: string,
  email: string,
  displayName?: string | null,
  photoUrl?: string | null
) {
  try {
    const result = await db
      .insert(users)
      .values({
        uid,
        email,
        displayName: displayName || email.split('@')[0] || 'Producer',
        photoUrl: photoUrl || null,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email,
          displayName: displayName || email.split('@')[0] || 'Producer',
          photoUrl: photoUrl || null,
        },
      })
      .returning();

    return result[0];
  } catch (error) {
    console.error('Database error in getOrCreateUser:', error);
    throw new Error('Database connection failed while syncing user profile.', { cause: error });
  }
}

export async function listPublicPresets(limit = 36) {
  try {
    return await db
      .select()
      .from(presets)
      .where(eq(presets.isPublic, true))
      .orderBy(desc(presets.createdAt))
      .limit(limit);
  } catch (error) {
    console.error('Database error in listPublicPresets:', error);
    throw new Error('Unable to query Cloud SQL community presets.', { cause: error });
  }
}

export async function listUserPresets(uid: string) {
  try {
    return await db
      .select()
      .from(presets)
      .where(eq(presets.userUid, uid))
      .orderBy(desc(presets.updatedAt));
  } catch (error) {
    console.error('Database error in listUserPresets:', error);
    throw new Error('Unable to query your saved Cloud SQL presets.', { cause: error });
  }
}

export async function getPresetBySlug(slug: string) {
  try {
    const rows = await db
      .select()
      .from(presets)
      .where(eq(presets.slug, slug))
      .limit(1);
    return rows[0] || null;
  } catch (error) {
    console.error('Database error in getPresetBySlug:', error);
    throw new Error('Database error while loading preset from Cloud SQL.', { cause: error });
  }
}

export async function createPresetRecord(
  uid: string,
  authorName: string,
  payload: CreatePresetPayload
) {
  try {
    const slug = generateSlug(payload.name);
    return await db.transaction(async (tx) => {
      const inserted = await tx
        .insert(presets)
        .values({
          slug,
          userUid: uid,
          authorName,
          name: payload.name,
          description: payload.description || '',
          shaderId: payload.shaderId,
          version: payload.version || '1.0',
          dspConfig: payload.dspConfig,
          uniforms: payload.uniforms,
          modulations: payload.modulations,
          postProcess: payload.postProcess,
          thumbnailDataUrl: payload.thumbnailDataUrl || null,
          forkedFromSlug: payload.forkedFromSlug || null,
          isPublic: payload.isPublic ?? true,
        })
        .returning();

      if (payload.forkedFromSlug) {
        await tx
          .update(presets)
          .set({ forkCount: sql`${presets.forkCount} + 1` })
          .where(eq(presets.slug, payload.forkedFromSlug));
      }

      return inserted[0];
    });
  } catch (error) {
    console.error('Database error in createPresetRecord:', error);
    throw new Error('Cloud SQL write failed: preset could not be saved.', { cause: error });
  }
}

export async function forkPresetBySlugRecord(
  sourceSlug: string,
  uid: string,
  authorName: string,
  overrides?: { name?: string; description?: string; thumbnailDataUrl?: string; isPublic?: boolean }
) {
  try {
    return await db.transaction(async (tx) => {
      const sourceRows = await tx
        .select()
        .from(presets)
        .where(eq(presets.slug, sourceSlug))
        .limit(1);

      const source = sourceRows[0];
      if (!source) {
        return null;
      }

      const forkName = (overrides?.name || `${source.name} (Fork)`).slice(0, 64);
      const newSlug = generateSlug(forkName);

      const inserted = await tx
        .insert(presets)
        .values({
          slug: newSlug,
          userUid: uid,
          authorName,
          name: forkName,
          description: overrides?.description ?? source.description ?? '',
          shaderId: source.shaderId,
          version: source.version || '1.0',
          dspConfig: source.dspConfig,
          uniforms: source.uniforms,
          modulations: source.modulations,
          postProcess: source.postProcess,
          thumbnailDataUrl: overrides?.thumbnailDataUrl ?? source.thumbnailDataUrl ?? null,
          forkedFromSlug: source.slug,
          isPublic: overrides?.isPublic ?? true,
        })
        .returning();

      await tx
        .update(presets)
        .set({ forkCount: sql`${presets.forkCount} + 1` })
        .where(eq(presets.slug, source.slug));

      return inserted[0];
    });
  } catch (error) {
    console.error('Database error in forkPresetBySlugRecord:', error);
    throw new Error('Cloud SQL transaction failed: preset could not be forked.', { cause: error });
  }
}

export async function updatePresetRecord(
  slug: string,
  uid: string,
  payload: CreatePresetPayload
) {
  try {
    const updated = await db
      .update(presets)
      .set({
        name: payload.name,
        description: payload.description || '',
        shaderId: payload.shaderId,
        dspConfig: payload.dspConfig,
        uniforms: payload.uniforms,
        modulations: payload.modulations,
        postProcess: payload.postProcess,
        thumbnailDataUrl: payload.thumbnailDataUrl || null,
        isPublic: payload.isPublic ?? true,
        updatedAt: new Date(),
      })
      .where(and(eq(presets.slug, slug), eq(presets.userUid, uid)))
      .returning();

    return updated[0] || null;
  } catch (error) {
    console.error('Database error in updatePresetRecord:', error);
    throw new Error('Cloud SQL write failed: preset could not be updated.', { cause: error });
  }
}

export async function deletePresetRecord(slug: string, uid: string) {
  try {
    const deleted = await db
      .delete(presets)
      .where(and(eq(presets.slug, slug), eq(presets.userUid, uid)))
      .returning();
    return deleted.length > 0;
  } catch (error) {
    console.error('Database error in deletePresetRecord:', error);
    throw new Error('Cloud SQL write failed: preset could not be deleted.', { cause: error });
  }
}
