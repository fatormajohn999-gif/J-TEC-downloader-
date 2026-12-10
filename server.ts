import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import http from 'http';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import { createDevAuthController } from './server/devAuth';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.basename(__dirname) === 'dist-server' ? path.resolve(__dirname, '..') : __dirname;

const app = express();
app.set('trust proxy', 1);

const PORT = parseInt(process.env.PORT || '3000', 10);
const APP_API_KEY = (process.env.APP_API_KEY || '').trim();

function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveYtdlpBin(candidates: string[]): string {
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    if (isExecutableFile(candidate)) return candidate;
    try {
      fs.chmodSync(candidate, 0o755);
      if (isExecutableFile(candidate)) return candidate;
    } catch {
      // Ignore chmod failure and continue to next candidate
    }
  }
  return 'yt-dlp';
}

// Locate executable yt-dlp binary (local workspace bin, /tmp, or system PATH)
const LOCAL_YTDLP = path.resolve(ROOT_DIR, 'bin/yt-dlp');
const YTDLP_BIN = resolveYtdlpBin([LOCAL_YTDLP, '/tmp/yt-dlp']);

const devAuth = createDevAuthController({ ytdlpBinPath: YTDLP_BIN });
const ytdlpReady = YTDLP_BIN === 'yt-dlp' || isExecutableFile(YTDLP_BIN);
console.log(
  `[OmniDrop Startup] Initializing server (pid=${process.pid}, env=${process.env.NODE_ENV || 'development'}, port=${PORT}, ytdlpReady=${ytdlpReady}, apiKeyProtected=${Boolean(APP_API_KEY)}, devRoutes=[/api/dev,/dev]).`
);

// Mount Developer routes BEFORE general CORS so trusted-origin & x-api-key checks run cleanly
app.use('/api/dev', express.json({ limit: '64kb' }), devAuth.router);
app.use('/dev', express.json({ limit: '64kb' }), devAuth.router);

app.use(cors());
app.use(express.json());

const ALLOWED_DOMAINS = [
  'tiktok.com',
  'vt.tiktok.com',
  'youtube.com',
  'youtu.be',
  'instagram.com',
  'facebook.com',
  'fb.watch',
];

function validateUrl(rawUrl: unknown): string {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw { status: 400, message: 'Missing or empty URL' };
  }
  const cleanUrl = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    throw { status: 400, message: 'Invalid URL format provided' };
  }

  const hostname = parsed.hostname.toLowerCase();
  const isAllowed = ALLOWED_DOMAINS.some(
    (d) => hostname === d || hostname.endsWith('.' + d)
  );

  if (!isAllowed) {
    throw {
      status: 400,
      message: `Unsupported domain '${hostname}'. Only TikTok, YouTube, Instagram, and Facebook links are supported.`,
    };
  }

  return cleanUrl;
}

function verifyApiKey(req: Request, res: Response, next: NextFunction) {
  if (APP_API_KEY) {
    const key = req.headers['x-api-key'];
    if (key !== APP_API_KEY) {
      return res.status(401).json({ error: 'Invalid or missing API key (x-api-key header required)' });
    }
  }
  next();
}

// Health & non-sensitive route-registration diagnostic endpoints
const handleHealth = (req: Request, res: Response) => {
  const startNs = process.hrtime.bigint();
  res.json({
    status: 'ok',
    service: 'omnidrop-express',
    version: '1.0.0',
    buildId: 'omnidrop-prod-mjs',
    timestamp: new Date().toISOString(),
    routes: {
      health: true,
      info: true,
      download: true,
      speedtest: true,
      devStatus: true,
    },
    devAuth: {
      mounted: true,
      routes: ['/api/dev', '/dev'],
      configured: true,
      authRequired: false,
      apiKeyProtected: Boolean(APP_API_KEY),
    },
  });
  const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
  console.log(`[OmniDrop Health] ${req.method} ${req.path} -> ${res.statusCode} (${elapsedMs.toFixed(1)}ms)`);
};
app.get('/health', handleHealth);
app.get('/api/health', handleHealth);

// Speed test endpoints (for primary/backup server diagnostics)
const handleSpeedtest = async (req: Request, res: Response) => {
  const { default: cryptoMod } = await import('node:crypto');
  const rawSize = parseInt(String(req.query?.size || '2000000'), 10);
  const size = Number.isFinite(rawSize) && rawSize > 0 ? Math.min(rawSize, 5_000_000) : 2_000_000;
  res.setHeader('Content-Type', 'application/octet-stream');
  res.setHeader('Content-Length', String(size));
  res.setHeader('Content-Encoding', 'identity');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.send(cryptoMod.randomBytes(size));
};
app.get('/speedtest', verifyApiKey, handleSpeedtest);
app.get('/api/speedtest', verifyApiKey, handleSpeedtest);

// Video Information endpoint
const handleInfo = async (req: Request, res: Response) => {
  try {
    const url = validateUrl(req.body?.url);

    // Spawn yt-dlp with JSON dump
    const args = [
      '--dump-single-json',
      '--skip-download',
      '--no-warnings',
      '--socket-timeout', '15',
      url,
    ];

    const child = spawn(YTDLP_BIN, args, { timeout: 30000 });
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });

    child.on('close', (code) => {
      if (code !== 0) {
        const lowerErr = stderr.toLowerCase();
        if (lowerErr.includes('private') || lowerErr.includes('login required')) {
          return res.status(403).json({ error: 'This video is private or requires authentication to view.' });
        }
        if (lowerErr.includes('404') || lowerErr.includes('not found') || lowerErr.includes('does not exist')) {
          return res.status(404).json({ error: 'The requested video was not found or has been deleted.' });
        }
        return res.status(400).json({ error: 'Could not extract video details. Please ensure the link is public and accessible.' });
      }

      try {
        const info = JSON.parse(stdout);
        const formats: Array<{ height?: number; vcodec?: string; filesize?: number; filesize_approx?: number }> = info.formats || [];
        const detectedHeights = new Set<number>();
        let estFilesize = info.filesize || info.filesize_approx || 0;
        for (const f of formats) {
          if (typeof f.height === 'number') {
            detectedHeights.add(f.height);
          }
          const fsVal = f.filesize || f.filesize_approx || 0;
          if (fsVal > estFilesize) {
            estFilesize = fsVal;
          }
        }

        const qualities: string[] = [];
        for (const h of [1080, 720, 480, 360]) {
          if (Array.from(detectedHeights).some((dh) => dh >= h)) {
            qualities.push(`${h}p`);
          }
        }

        if (qualities.length === 0) {
          qualities.push('best');
        } else if (!qualities.includes('best')) {
          qualities.unshift('best');
        }
        qualities.push('audio');

        let platform = 'video';
        const extractor = (info.extractor_key || info.extractor || '').toLowerCase();
        if (extractor.includes('tiktok') || url.includes('tiktok')) platform = 'tiktok';
        else if (extractor.includes('youtube') || url.includes('youtu')) platform = 'youtube';
        else if (extractor.includes('instagram') || url.includes('instagr')) platform = 'instagram';
        else if (extractor.includes('facebook') || url.includes('fb')) platform = 'facebook';

        return res.json({
          title: info.title || 'Video Download',
          thumbnail: info.thumbnail || '',
          duration: info.duration || 0,
          uploader: info.uploader || info.channel || info.creator || 'Creator',
          qualities,
          platform,
          id: info.id || '',
          filesize: estFilesize > 0 ? estFilesize : undefined,
        });
      } catch {
        return res.status(500).json({ error: 'Failed to parse video metadata response.' });
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      console.error(`[OmniDrop Extractor] /info spawn failed (code=${err?.code || 'UNKNOWN'})`);
      return res.status(500).json({ error: 'Failed to spawn video extractor service.' });
    });
  } catch (err: any) {
    return res.status(err.status || 500).json({ error: err.message || 'Error processing video URL.' });
  }
};
app.post('/info', verifyApiKey, handleInfo);
app.post('/api/info', verifyApiKey, handleInfo);

// Video Download endpoint
const handleDownload = async (req: Request, res: Response) => {
  let tempFilePath = '';
  try {
    const url = validateUrl(req.body?.url);
    const quality = (req.body?.quality || 'best').toString().toLowerCase().trim();

    const uniqueId = Math.random().toString(36).substring(2, 10);
    const tempDir = os.tmpdir();
    const tempPrefix = path.join(tempDir, `omnidrop_${uniqueId}`);

    let formatSpec = 'bv*+ba/b';
    let isAudio = false;

    if (quality === 'audio') {
      formatSpec = 'ba/b';
      isAudio = true;
    } else if (quality === '1080p') {
      formatSpec = 'bv*[height<=1080]+ba/b[height<=1080]/b';
    } else if (quality === '720p') {
      formatSpec = 'bv*[height<=720]+ba/b[height<=720]/b';
    } else if (quality === '480p') {
      formatSpec = 'bv*[height<=480]+ba/b[height<=480]/b';
    } else if (quality === '360p') {
      formatSpec = 'bv*[height<=360]+ba/b[height<=360]/b';
    }

    const args = [
      '--format', formatSpec,
      '--no-warnings',
      '--socket-timeout', '30',
      '--output', `${tempPrefix}.%(ext)s`,
    ];

    if (isAudio) {
      args.push('--extract-audio', '--audio-format', 'mp3', '--audio-quality', '192K');
    } else {
      args.push('--merge-output-format', 'mp4');
    }

    args.push(url);

    const child = spawn(YTDLP_BIN, args, { timeout: 150000 });
    let stderr = '';

    child.stderr.on('data', (d) => { stderr += d.toString(); });

    child.on('close', (code) => {
      if (code !== 0) {
        return res.status(400).json({
          error: 'Download failed. The media may be protected, restricted, or unavailable.',
        });
      }

      // Locate the downloaded file
      const expectedExts = isAudio ? ['.mp3', '.m4a'] : ['.mp4', '.mkv', '.webm'];
      let foundPath = '';
      for (const ext of expectedExts) {
        const candidate = `${tempPrefix}${ext}`;
        if (fs.existsSync(candidate)) {
          foundPath = candidate;
          break;
        }
      }

      if (!foundPath) {
        // Search directory for prefix
        const files = fs.readdirSync(tempDir);
        const match = files.find((f) => f.startsWith(`omnidrop_${uniqueId}`));
        if (match) {
          foundPath = path.join(tempDir, match);
        }
      }

      if (!foundPath || !fs.existsSync(foundPath)) {
        return res.status(500).json({ error: 'Downloaded file could not be finalized.' });
      }

      tempFilePath = foundPath;
      const stat = fs.statSync(foundPath);
      const ext = path.extname(foundPath) || (isAudio ? '.mp3' : '.mp4');
      const filename = `OmniDrop_${uniqueId}${ext}`;
      const contentType = isAudio ? 'audio/mpeg' : 'video/mp4';

      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.setHeader('Content-Type', contentType);
      res.setHeader('Content-Length', stat.size);

      const fileStream = fs.createReadStream(foundPath);
      fileStream.pipe(res);

      const cleanup = () => {
        try {
          if (tempFilePath && fs.existsSync(tempFilePath)) {
            fs.unlinkSync(tempFilePath);
          }
        } catch {
          // Ignored
        }
      };

      fileStream.on('end', cleanup);
      fileStream.on('close', cleanup);
      res.on('finish', cleanup);
      res.on('error', cleanup);
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      console.error(`[OmniDrop Extractor] /download spawn failed (code=${err?.code || 'UNKNOWN'})`);
      return res.status(500).json({ error: 'Failed to execute video download processor.' });
    });
  } catch (err: any) {
    if (tempFilePath && fs.existsSync(tempFilePath)) {
      try { fs.unlinkSync(tempFilePath); } catch {}
    }
    return res.status(err.status || 500).json({ error: err.message || 'Error executing download request.' });
  }
};
app.post('/download', verifyApiKey, handleDownload);
app.post('/api/download', verifyApiKey, handleDownload);

async function startServer() {
  const httpServer = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const isHmrDisabled = process.env.DISABLE_HMR === 'true';
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(ROOT_DIR, 'dist');
    const indexPath = path.resolve(distPath, 'index.html');
    if (fs.existsSync(distPath)) {
      app.use(express.static(distPath));
    }
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) {
        return res.status(404).json({ error: 'Not found' });
      }
      if (fs.existsSync(indexPath)) {
        return res.sendFile(indexPath);
      }
      return res.status(404).json({ error: 'Frontend bundle not built' });
    });
  }

  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    console.error(
      `[OmniDrop Startup] HTTP bind failed on 0.0.0.0:${PORT} (code=${err.code || 'UNKNOWN'}): ${err.message}`
    );
    process.exit(1);
  });

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `[OmniDrop] Express server listening on 0.0.0.0:${PORT} | routes=/health,/api/health,/info,/download,/speedtest,/api/dev/status | apiKeyProtected=${Boolean(APP_API_KEY)}`
    );
  });
}

startServer().catch((err) => {
  console.error('[OmniDrop Startup] Failed to start server:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
