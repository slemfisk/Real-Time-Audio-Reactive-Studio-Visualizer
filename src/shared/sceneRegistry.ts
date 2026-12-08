/**
 * Canonical registry of shader scene IDs.
 *
 * Shared by the client (shader modules, factory presets) and the server (Zod payload
 * validation + Drizzle column typing), so a patch can only be saved, forked, or shared via
 * /p/:slug with a scene the renderer can compile. This module must stay free of GLSL / Vite
 * imports because the Express server loads it directly under tsx.
 *
 * Append new scenes at the end; never rename or remove an ID that may already be persisted.
 */
export const SHADER_SCENE_IDS = [
  'fluid_spectrum_v2',
  'harmonic_torus_3d',
  'spectral_horizon',
  'reaction_cymatics',
  'monolith_grid',
  'harmonic_ferrofluid',
  'phosphor_vectorfield',
] as const;

export type ShaderSceneId = (typeof SHADER_SCENE_IDS)[number];

export function isShaderSceneId(value: string): value is ShaderSceneId {
  return (SHADER_SCENE_IDS as readonly string[]).includes(value);
}
