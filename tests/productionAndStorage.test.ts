import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const ROOT = process.cwd();

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr !== 'string') {
        const { port } = addr;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error('Failed to allocate port')));
      }
    });
  });
}

function ensureProductionBundleBuilt(): string {
  const bundlePath = path.join(ROOT, 'dist-server', 'server.mjs');
  const gatewayBundlePath = path.join(ROOT, 'dist-server', 'gateway.mjs');
  if (!fs.existsSync(bundlePath) || !fs.existsSync(gatewayBundlePath)) {
    const buildRes = spawnSync('npm', ['run', 'build'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    assert.equal(
      buildRes.status,
      0,
      `Expected npm run build to succeed: ${buildRes.stderr || buildRes.stdout}`
    );
  }
  assert.ok(fs.existsSync(bundlePath), 'dist-server/server.mjs must exist after build');
  assert.ok(fs.existsSync(gatewayBundlePath), 'dist-server/gateway.mjs must exist after build');
  return bundlePath;
}

test('Production Express bundle serves /health, /api/health, owner auth, /api/dev/diagnostics, enforces APP_API_KEY, and hides secrets', async () => {
  const bundlePath = ensureProductionBundleBuilt();
  const port = await getFreePort();
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnidrop-prod-test-'));
  const secretApiKey = `prod-api-key-${crypto.randomBytes(12).toString('hex')}`;

  const child = spawn('node', [bundlePath], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      APP_API_KEY: secretApiKey,
      DEV_AUTH_STATE_DIR: stateDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let logs = '';
  child.stdout.on('data', (chunk) => {
    logs += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    logs += chunk.toString();
  });

  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Wait until /health responds
    const deadline = Date.now() + 10_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        throw new Error(`Production server exited early (${child.exitCode}): ${logs}`);
      }
      try {
        const probe = await fetch(`${baseUrl}/health`, {
          headers: { 'x-api-key': secretApiKey },
        });
        if (probe.ok) {
          ready = true;
          break;
        }
      } catch {
        // Server still binding
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.equal(ready, true, `Timed out waiting for production server. Logs:\n${logs}`);

    for (const healthPath of ['/health', '/api/health']) {
      const res = await fetch(`${baseUrl}${healthPath}`);
      assert.equal(res.status, 200, `${healthPath} should return 200`);
      const bodyText = await res.text();
      assert.equal(bodyText.includes(secretApiKey), false);
      assert.equal(bodyText.includes('fatormajohn999@gmail.com'), false);

      const json = JSON.parse(bodyText);
      assert.equal(json.status, 'ok');
      assert.equal(json.service, 'omnidrop-worker');
      assert.equal(json.routes?.health, true);
      assert.equal(json.routes?.devStatus, true);
      assert.equal(json.devAuth?.mounted, true);
      assert.equal(json.devAuth?.configured, true);
      assert.equal(json.devAuth?.authRequired, true);
      assert.equal(json.devAuth?.apiKeyProtected, true);
    }

    // Missing x-api-key is rejected on Developer endpoints
    const unauthStatusRes = await fetch(`${baseUrl}/api/dev/status`);
    assert.equal(unauthStatusRes.status, 401);

    const devStatusRes = await fetch(`${baseUrl}/api/dev/status`, {
      headers: { 'x-api-key': secretApiKey },
    });
    assert.equal(devStatusRes.status, 200, '/api/dev/status must return 200 in production with valid x-api-key');
    const devStatusText = await devStatusRes.text();
    assert.equal(devStatusText.includes(secretApiKey), false);
    const devStatus = JSON.parse(devStatusText);
    assert.equal(devStatus.ready, true);
    assert.equal(devStatus.authRequired, true);
    assert.equal(devStatus.apiKeyProtectionEnabled, true);
    assert.equal(devStatus.persistenceMode, 'persistent_disk');

    // /api/dev/diagnostics without owner session fails closed with 401
    const noSessDiag = await fetch(`${baseUrl}/api/dev/diagnostics`, {
      headers: { 'x-api-key': secretApiKey },
    });
    assert.equal(noSessDiag.status, 401);

    // Owner claim + TOTP enrollment unlocks authenticated /api/dev/diagnostics on compiled production bundle
    const claimRes = await fetch(`${baseUrl}/api/dev/claim`, {
      method: 'POST',
      headers: { 'x-api-key': secretApiKey, 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({ email: 'prod-owner@omnidrop.example', password: 'ProdPassword#2026' }),
    });
    assert.equal(claimRes.status, 200);
    const claimJson = await claimRes.json();

    const qrRes = await fetch(`${baseUrl}/api/dev/totp/enroll`, {
      method: 'POST',
      headers: { 'x-api-key': secretApiKey, 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({ challengeToken: claimJson.challengeToken }),
    });
    const qrJson = await qrRes.json();
    const { generateTotpCodeForStep } = await import('../server/devAuth');
    const totpCode = generateTotpCodeForStep(qrJson.manualEntryKey, Math.floor(Date.now() / 1000 / 30));

    const confirmRes = await fetch(`${baseUrl}/api/dev/totp/enroll`, {
      method: 'POST',
      headers: { 'x-api-key': secretApiKey, 'Content-Type': 'application/json', 'X-Requested-With': 'OmniDrop' },
      body: JSON.stringify({ challengeToken: claimJson.challengeToken, code: totpCode }),
    });
    assert.equal(confirmRes.status, 200);
    const { sessionToken } = await confirmRes.json();

    const devDiagRes = await fetch(`${baseUrl}/api/dev/diagnostics`, {
      headers: { 'x-api-key': secretApiKey, Authorization: `Bearer ${sessionToken}` },
    });
    assert.equal(devDiagRes.status, 200);
    const devDiagText = await devDiagRes.text();
    assert.equal(devDiagText.includes(secretApiKey), false);
    assert.equal(devDiagText.includes(stateDir), false);
    const devDiag = JSON.parse(devDiagText);
    assert.equal(devDiag.ok, true);
    assert.equal(devDiag.authRequired, true);
    assert.equal(devDiag.server?.apiKeyProtectionEnabled, true);

    const speedRes = await fetch(`${baseUrl}/speedtest?size=1024`, {
      headers: { 'x-api-key': secretApiKey },
    });
    assert.equal(speedRes.status, 200);
    const buf = await speedRes.arrayBuffer();
    assert.equal(buf.byteLength, 1024);

    const missingApiRes = await fetch(`${baseUrl}/api/does-not-exist`);
    assert.equal(missingApiRes.status, 404);
    assert.match(missingApiRes.headers.get('content-type') || '', /application\/json/);
    const missingJson = await missingApiRes.json();
    assert.equal(missingJson.error, 'Not found');
  } finally {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => {
      const t = setTimeout(() => {
        if (child.exitCode === null) child.kill('SIGKILL');
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }

  assert.match(logs, /\[OmniDrop Startup\] Initializing server \(pid=\d+, env=production/);
  assert.match(logs, /\[OmniDrop\] Express (?:worker|server) listening on 0\.0\.0\.0:\d+/);
  assert.match(logs, /\[OmniDrop Health\] GET \/health -> 200 \(\d+\.\d+ms\)/);
  assert.match(logs, /\[OmniDrop Health\] GET \/api\/health -> 200 \(\d+\.\d+ms\)/);
  assert.equal(logs.includes(secretApiKey), false);
  assert.equal(/https?:\/\//i.test(logs), false);
});

test('Deployment config builds and launches root Express server and 4-node Gateway cleanly', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.build, /vite build/);
  assert.match(pkg.scripts.build, /esbuild server\.ts .*dist-server\/server\.mjs/);
  assert.match(pkg.scripts.build, /esbuild gateway\.ts .*dist-server\/gateway\.mjs/);
  assert.equal(pkg.scripts.start, 'node dist-server/server.mjs');
  assert.equal(pkg.scripts['start:gateway'], 'node dist-server/gateway.mjs');

  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /npm run build/);
  assert.match(dockerfile, /OMNIDROP_ROLE/);
  assert.match(dockerfile, /npm run start:gateway/);

  const renderYaml = fs.readFileSync(path.join(ROOT, 'render.yaml'), 'utf8');
  assert.match(renderYaml, /plan:\s*starter/);
  assert.match(renderYaml, /dockerfilePath:\s*\.\/Dockerfile/);
  assert.match(renderYaml, /dockerContext:\s*\./);
  assert.match(renderYaml, /healthCheckPath:\s*\/health/);
  assert.match(renderYaml, /mountPath:\s*\/var\/data/);
  assert.match(renderYaml, /key:\s*GATEWAY_STATE_DIR/);
  assert.match(renderYaml, /key:\s*DEV_AUTH_STATE_DIR/);

  const deployPagesYml = fs.readFileSync(path.join(ROOT, '.github/workflows/deploy-pages.yml'), 'utf8');
  assert.match(deployPagesYml, /jobs:\s*\n\s*build:/);
  assert.match(deployPagesYml, /upload-pages-artifact@v3/);
  assert.match(deployPagesYml, /deploy:\s*\n\s*needs:\s*build/);
  assert.match(deployPagesYml, /deploy-pages@v4/);
});

test('server/devAuth.ts resolves DEV_AUTH_STATE_DIR consistently with DEV_STATE_DIR fallback', async () => {
  const { validateDevAuthConfig } = await import('../server/devAuth');
  const baseEnv: NodeJS.ProcessEnv = {
    NODE_ENV: 'production',
  };

  const withRenderVar = validateDevAuthConfig({
    ...baseEnv,
    DEV_AUTH_STATE_DIR: '/var/data/omnidrop-dev-auth',
  });
  assert.equal(withRenderVar.ready, true);
  assert.equal(withRenderVar.hasCustomStateDir, true);
  assert.equal(withRenderVar.stateDir, path.resolve('/var/data/omnidrop-dev-auth'));

  const withLegacyVar = validateDevAuthConfig({
    ...baseEnv,
    DEV_STATE_DIR: '/var/data/legacy-dev-auth',
  });
  assert.equal(withLegacyVar.ready, true);
  assert.equal(withLegacyVar.hasCustomStateDir, true);
  assert.equal(withLegacyVar.stateDir, path.resolve('/var/data/legacy-dev-auth'));

  const withBothVars = validateDevAuthConfig({
    ...baseEnv,
    DEV_AUTH_STATE_DIR: '/var/data/omnidrop-dev-auth',
    DEV_STATE_DIR: '/var/data/legacy-dev-auth',
  });
  assert.equal(withBothVars.stateDir, path.resolve('/var/data/omnidrop-dev-auth'));
});

test('Videos three-dot menu renders via portal and exposes Save to phone, Convert to audio, Favorites, and bulk delete safety notice', () => {
  const videosTsx = fs.readFileSync(path.join(ROOT, 'src/components/VideosScreen.tsx'), 'utf8');
  assert.ok(/createPortal\(/.test(videosTsx), 'VideosScreen should render modals via createPortal');
  assert.ok(/document\.body/.test(videosTsx), 'VideosScreen portal should mount in document.body');
  assert.ok(/Save to phone/.test(videosTsx), 'VideosScreen menu should expose Save to phone');
  assert.ok(/Convert to audio/.test(videosTsx), 'VideosScreen menu should expose Convert to audio');
  assert.ok(/Add to Favorites/.test(videosTsx), 'VideosScreen menu should expose Add to Favorites');
  assert.ok(/Remove from Favorites/.test(videosTsx), 'VideosScreen menu should expose Remove from Favorites');
  assert.ok(
    /copies separately saved to your phone will remain untouched/i.test(videosTsx),
    'VideosScreen bulk delete dialog should confirm saved phone copies remain untouched'
  );

  const pluginTs = fs.readFileSync(path.join(ROOT, 'src/plugins/videoDownloader.ts'), 'utf8');
  assert.ok(/saveVideoToPhone\(/.test(pluginTs), 'VideoDownloader plugin bridge must declare saveVideoToPhone');
});

test('Native Android downloads default videos to private app storage and only copy to MediaStore on explicit Save to phone', () => {
  const pluginKt = fs.readFileSync(path.join(ROOT, 'app/android-native/VideoDownloaderPlugin.kt'), 'utf8');
  assert.ok(/PRIVATE_VIDEOS_DIR_NAME\s*=\s*"omnidrop_videos"/.test(pluginKt));
  assert.ok(/fun getPrivateVideosDir\(context: Context\): File/.test(pluginKt));
  assert.ok(/File\(context\.filesDir,\s*PRIVATE_VIDEOS_DIR_NAME\)/.test(pluginKt));
  assert.ok(/@PluginMethod\s+fun saveVideoToPhone\(call: PluginCall\)/.test(pluginKt));
  assert.ok(/getPrivateVideosDir\(appContext\)/.test(pluginKt));

  const serviceKt = fs.readFileSync(path.join(ROOT, 'app/android-native/FloatingBubbleService.kt'), 'utf8');
  assert.ok(/VideoDownloaderPlugin\.getPrivateVideosDir\(this@FloatingBubbleService\)/.test(serviceKt));

  const workflowYml = fs.readFileSync(path.join(ROOT, '.github/workflows/build-apk.yml'), 'utf8');
  assert.ok(/omnidrop_private_videos/.test(workflowYml));
  assert.ok(/path="omnidrop_videos\/"/.test(workflowYml));
});

test('server.ts and Dockerfile ensure executable yt-dlp resolution instead of failing with EACCES', () => {
  const serverTs = fs.readFileSync(path.join(ROOT, 'server.ts'), 'utf8');
  assert.match(serverTs, /function isExecutableFile\(/);
  assert.match(serverTs, /fs\.constants\.X_OK/);
  assert.match(serverTs, /function resolveYtdlpBin\(/);
  assert.match(serverTs, /fs\.chmodSync\(candidate,\s*0o755\)/);

  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /chmod \+x bin\/yt-dlp/);
});

test('Android download pipeline fails over on connect-phase timeouts and preserves native API keys on blank JS sync', () => {
  const httpRespKt = fs.readFileSync(path.join(ROOT, 'app/android-native/HttpResponseData.kt'), 'utf8');
  assert.match(httpRespKt, /val isConnectTimeout:\s*Boolean\s*=\s*false/);

  const pluginKt = fs.readFileSync(path.join(ROOT, 'app/android-native/VideoDownloaderPlugin.kt'), 'utf8');
  assert.match(pluginKt, /isConnectTimeout\s*=\s*isConnTimeout/);
  assert.match(pluginKt, /\(infoResp\.isConnectionError \|\| infoResp\.isConnectTimeout\) && hasNextCandidate/);
  assert.match(pluginKt, /\(resp\.isConnectionError \|\| resp\.isConnectTimeout\) && hasNextCandidate/);
  assert.match(pluginKt, /val existingPrimaryKey = prefs\.getString\("api_key",\s*""\)/);
  assert.match(pluginKt, /val effectiveApiKey = when/);
  assert.match(pluginKt, /val effectiveBackupApiKey = when/);
  assert.match(pluginKt, /call\.getString\("apiKey"\)\?\.trim\(\)\?\.takeIf \{ it\.isNotEmpty\(\) \}/);
  assert.match(pluginKt, /call\.getString\("backupApiKey"\)\?\.trim\(\)\?\.takeIf \{ it\.isNotEmpty\(\) \}/);

  const serviceKt = fs.readFileSync(path.join(ROOT, 'app/android-native/FloatingBubbleService.kt'), 'utf8');
  assert.match(serviceKt, /\(infoResp\.isConnectionError \|\| infoResp\.isConnectTimeout\) && hasNextCandidate/);
  assert.match(serviceKt, /\(resp\.isConnectionError \|\| resp\.isConnectTimeout\) && hasNextCandidate/);
  assert.match(serviceKt, /val primarySnap = VideoDownloaderPlugin\.normalizeBaseServerUrl\(urlSnapshot\)/);
});
