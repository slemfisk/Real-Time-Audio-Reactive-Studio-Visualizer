import express, { Request, Response, NextFunction } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as dotenv from 'dotenv';
import { z } from 'zod';
import { requireAuth, optionalAuth, type AuthRequest } from './src/middleware/auth.ts';
import {
  getOrCreateUser,
  listPublicPresets,
  listUserPresets,
  getPresetBySlug,
  createPresetRecord,
  forkPresetBySlugRecord,
  updatePresetRecord,
  deletePresetRecord,
} from './src/db/repository.ts';
import { CreatePresetPayloadSchema } from './src/shared/validation.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ForkPresetOverridesSchema = z.object({
  name: z.string().trim().min(2).max(64).optional(),
  description: z.string().trim().max(240).optional(),
  thumbnailDataUrl: z
    .string()
    .max(350_000)
    .refine(
      (val) =>
        !val ||
        val.startsWith('data:image/jpeg;base64,') ||
        val.startsWith('data:image/webp;base64,') ||
        val.startsWith('data:image/png;base64,'),
      { message: 'Thumbnail must be a valid base64 image data URL' }
    )
    .optional(),
  isPublic: z.boolean().optional(),
});

// Lightweight in-memory sliding-window rate limiter for preset mutations
const rateBuckets = new Map<string, number[]>();
function rateLimitMutations(maxPerMinute = 20) {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip || 'anon';
    const now = Date.now();
    const recent = (rateBuckets.get(key) || []).filter((ts) => now - ts < 60_000);
    if (recent.length >= maxPerMinute) {
      res.status(429).json({ error: 'Too many preset operations. Please wait a moment.' });
      return;
    }
    recent.push(now);
    rateBuckets.set(key, recent);
    next();
  };
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '2mb' }));

  // Sync Firebase user to Cloud SQL
  app.post('/api/auth/sync', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const user = await getOrCreateUser(
        req.user.uid,
        req.user.email || `${req.user.uid}@studio.local`,
        req.user.name || null,
        req.user.picture || null
      );
      res.json({ user });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Unable to sync profile';
      res.status(500).json({ error: message });
    }
  });

  // List public community presets directly from PostgreSQL
  app.get('/api/presets', async (_req: Request, res: Response) => {
    try {
      const items = await listPublicPresets(36);
      res.json({ presets: items });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load presets';
      res.status(500).json({ error: message });
    }
  });

  // List authenticated user's presets directly from PostgreSQL
  app.get('/api/presets/mine', requireAuth, async (req: AuthRequest, res: Response) => {
    try {
      if (!req.user) {
        res.status(401).json({ error: 'Unauthorized' });
        return;
      }
      const items = await listUserPresets(req.user.uid);
      res.json({ presets: items });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to load your presets';
      res.status(500).json({ error: message });
    }
  });

  // Fetch single preset by short slug (/p/:slug) directly from PostgreSQL
  app.get('/api/presets/:slug', optionalAuth, async (req: AuthRequest, res: Response) => {
    try {
      const slug = String(req.params.slug || '');
      const preset = await getPresetBySlug(slug);
      if (!preset) {
        res.status(404).json({ error: `Cloud patch "/p/${slug}" was not found in database.` });
        return;
      }
      if (!preset.isPublic && preset.userUid !== req.user?.uid) {
        res.status(403).json({ error: 'This cloud preset is private.' });
        return;
      }
      res.json({ preset });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : 'Failed to fetch preset';
      res.status(500).json({ error: message });
    }
  });

  // Create a new cloud preset in PostgreSQL
  app.post(
    '/api/presets',
    requireAuth,
    rateLimitMutations(20),
    async (req: AuthRequest, res: Response) => {
      try {
        if (!req.user) {
          res.status(401).json({ error: 'Unauthorized' });
          return;
        }
        const parsed = CreatePresetPayloadSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({
            error: 'Invalid preset configuration',
            details: parsed.error.issues.map((i) => i.message),
          });
          return;
        }

        const profile = await getOrCreateUser(
          req.user.uid,
          req.user.email || `${req.user.uid}@studio.local`,
          req.user.name || null,
          req.user.picture || null
        );

        const created = await createPresetRecord(
          req.user.uid,
          profile.displayName || 'Studio Producer',
          parsed.data
        );
        res.status(201).json({ preset: created });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Failed to save preset';
        res.status(500).json({ error: message });
      }
    }
  );

  // Dedicated PostgreSQL fork endpoint for /p/:slug patches
  app.post(
    '/api/presets/:slug/fork',
    requireAuth,
    rateLimitMutations(20),
    async (req: AuthRequest, res: Response) => {
      try {
        if (!req.user) {
          res.status(401).json({ error: 'Unauthorized' });
          return;
        }
        const slug = String(req.params.slug || '');
        const parsedOverrides = ForkPresetOverridesSchema.safeParse(req.body || {});
        if (!parsedOverrides.success) {
          res.status(400).json({
            error: 'Invalid fork parameters',
            details: parsedOverrides.error.issues.map((i) => i.message),
          });
          return;
        }

        const existing = await getPresetBySlug(slug);
        if (!existing) {
          res.status(404).json({ error: 'Source preset not found in database.' });
          return;
        }
        if (!existing.isPublic && existing.userUid !== req.user.uid) {
          res.status(403).json({ error: 'Cannot fork a private preset.' });
          return;
        }

        const profile = await getOrCreateUser(
          req.user.uid,
          req.user.email || `${req.user.uid}@studio.local`,
          req.user.name || null,
          req.user.picture || null
        );

        const forked = await forkPresetBySlugRecord(
          slug,
          req.user.uid,
          profile.displayName || 'Studio Producer',
          parsedOverrides.data
        );
        if (!forked) {
          res.status(404).json({ error: 'Source preset not found in database.' });
          return;
        }

        res.status(201).json({ preset: forked });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Failed to fork preset';
        res.status(500).json({ error: message });
      }
    }
  );

  // Update existing preset owned by user
  app.put(
    '/api/presets/:slug',
    requireAuth,
    rateLimitMutations(20),
    async (req: AuthRequest, res: Response) => {
      try {
        if (!req.user) {
          res.status(401).json({ error: 'Unauthorized' });
          return;
        }
        const parsed = CreatePresetPayloadSchema.safeParse(req.body);
        if (!parsed.success) {
          res.status(400).json({
            error: 'Invalid preset configuration',
            details: parsed.error.issues.map((i) => i.message),
          });
          return;
        }

        const slug = String(req.params.slug || '');
        const updated = await updatePresetRecord(slug, req.user.uid, parsed.data);
        if (!updated) {
          res.status(404).json({ error: 'Preset not found or unauthorized' });
          return;
        }
        res.json({ preset: updated });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Failed to update preset';
        res.status(500).json({ error: message });
      }
    }
  );

  // Delete preset owned by user
  app.delete(
    '/api/presets/:slug',
    requireAuth,
    rateLimitMutations(20),
    async (req: AuthRequest, res: Response) => {
      try {
        if (!req.user) {
          res.status(401).json({ error: 'Unauthorized' });
          return;
        }
        const slug = String(req.params.slug || '');
        const ok = await deletePresetRecord(slug, req.user.uid);
        if (!ok) {
          res.status(404).json({ error: 'Preset not found or unauthorized' });
          return;
        }
        res.json({ deleted: true });
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : 'Failed to delete preset';
        res.status(500).json({ error: message });
      }
    }
  );

  // Serve dynamic preset thumbnail image for OpenGraph /p/:slug previews
  app.get('/api/presets/:slug/thumbnail.jpg', async (req: Request, res: Response) => {
    try {
      const slug = String(req.params.slug || '');
      const preset = await getPresetBySlug(slug);
      if (!preset || !preset.isPublic || !preset.thumbnailDataUrl) {
        res.status(404).end();
        return;
      }
      const match = preset.thumbnailDataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
      if (!match) {
        res.status(404).end();
        return;
      }
      const mimeType = match[1];
      const buffer = Buffer.from(match[2], 'base64');
      res.setHeader('Content-Type', mimeType);
      res.setHeader('Cache-Control', 'public, max-age=3600');
      res.send(buffer);
    } catch {
      res.status(404).end();
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });

    app.get('/p/:slug', async (req: Request, res: Response, next: NextFunction) => {
      try {
        const slug = String(req.params.slug || '');
        let template = fs.readFileSync(path.resolve(__dirname, 'index.html'), 'utf-8');
        template = await vite.transformIndexHtml(req.originalUrl, template);
        try {
          const preset = await getPresetBySlug(slug);
          if (preset && preset.isPublic) {
            const title = escapeHtml(`${preset.name} by ${preset.authorName} — Vektor DSP`);
            const desc = escapeHtml(
              preset.description ||
                `Audio-reactive WebGL2 patch (${preset.shaderId}) on Vektor DSP.`
            );
            const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
            const ogImg = preset.thumbnailDataUrl
              ? `${appUrl}/api/presets/${encodeURIComponent(slug)}/thumbnail.jpg`
              : '';
            template = template
              .replace(/<title>.*?<\/title>/, `<title>${title}</title>`)
              .replace(
                /<meta property="og:title" content=".*?" \/>/,
                `<meta property="og:title" content="${title}" />`
              )
              .replace(
                /<meta property="og:description" content=".*?" \/>/,
                `<meta property="og:description" content="${desc}" />${
                  ogImg ? `\n    <meta property="og:image" content="${escapeHtml(ogImg)}" />` : ''
                }`
              );
          }
        } catch (dbErr) {
          // Let SPA mount so client /api/presets/:slug surfaces an explicit error toast
          console.error('OpenGraph lookup failed on /p/:slug:', dbErr);
        }
        res.status(200).set({ 'Content-Type': 'text/html' }).end(template);
      } catch (err) {
        next(err);
      }
    });

    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath, { index: false }));

    app.get('/p/:slug', async (req: Request, res: Response) => {
      const indexPath = path.join(distPath, 'index.html');
      let html = fs.readFileSync(indexPath, 'utf-8');
      try {
        const slug = String(req.params.slug || '');
        const preset = await getPresetBySlug(slug);
        if (preset && preset.isPublic) {
          const title = escapeHtml(`${preset.name} by ${preset.authorName} — Vektor DSP`);
          const desc = escapeHtml(
            preset.description ||
              `Audio-reactive WebGL2 patch (${preset.shaderId}) on Vektor DSP.`
          );
          const appUrl = (process.env.APP_URL || '').replace(/\/$/, '');
          const ogImg = preset.thumbnailDataUrl
            ? `${appUrl}/api/presets/${encodeURIComponent(slug)}/thumbnail.jpg`
            : '';
          html = html
            .replace(/<title>.*?<\/title>/, `<title>${title}</title>`)
            .replace(
              /<meta property="og:title" content=".*?" \/>/,
              `<meta property="og:title" content="${title}" />`
            )
            .replace(
              /<meta property="og:description" content=".*?" \/>/,
              `<meta property="og:description" content="${desc}" />${
                ogImg ? `\n    <meta property="og:image" content="${escapeHtml(ogImg)}" />` : ''
              }`
            );
        }
      } catch {
        // SPA client will surface explicit DB error toast on /api/presets/:slug
      }
      res.status(200).set({ 'Content-Type': 'text/html' }).send(html);
    });

    app.get('*all', (_req: Request, res: Response) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Vektor DSP Studio server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
