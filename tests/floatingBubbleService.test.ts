import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const ROOT = process.cwd();

test('Generated Capacitor AndroidManifest.xml patched by build-apk.yml is valid XML with Android 13+/14+ FGS specialUse requirements', () => {
  const workflowPath = path.join(ROOT, '.github/workflows/build-apk.yml');
  const workflow = fs.readFileSync(workflowPath, 'utf8');

  // Extract Capacitor 8 template AndroidManifest.xml
  const templateTar = path.join(ROOT, 'node_modules/@capacitor/cli/assets/android-template.tar.gz');
  assert.ok(fs.existsSync(templateTar), 'Capacitor android-template.tar.gz must exist');
  const baseManifest = execFileSync(
    'tar',
    ['-xOzf', templateTar, 'app/src/main/AndroidManifest.xml'],
    { encoding: 'utf8' }
  );

  // Extract perms & comps snippets from build-apk.yml to verify the actual workflow patch
  const permsMatch = workflow.match(/perms = \(([\s\S]*?)\n\s+\)/);
  const compsMatch = workflow.match(/comps = \(([\s\S]*?)\n\s+\)/);
  assert.ok(permsMatch, 'build-apk.yml must define perms manifest patch');
  assert.ok(compsMatch, 'build-apk.yml must define comps manifest patch');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'omnidrop-manifest-test-'));
  const manifestFile = path.join(tmpDir, 'AndroidManifest.xml');
  fs.writeFileSync(manifestFile, baseManifest, 'utf8');

  try {
    const pyScript = `
import xml.etree.ElementTree as ET
p = ${JSON.stringify(manifestFile)}
s = open(p).read()
perms = (${permsMatch[1]}
)
comps = (${compsMatch[1]}
)
assert "FloatingBubbleService" not in s
s = s.replace("<application", perms + "    <application", 1)
s = s.replace("</application>", comps + "    </application>", 1)
open(p, "w").write(s)

tree = ET.parse(p)
root = tree.getroot()
ns = {"android": "http://schemas.android.com/apk/res/android"}
attr = "{http://schemas.android.com/apk/res/android}"

perm_names = {el.get(attr + "name") for el in root.findall("uses-permission")}
required_perms = {
    "android.permission.INTERNET",
    "android.permission.SYSTEM_ALERT_WINDOW",
    "android.permission.FOREGROUND_SERVICE",
    "android.permission.FOREGROUND_SERVICE_SPECIAL_USE",
    "android.permission.POST_NOTIFICATIONS",
    "android.permission.VIBRATE",
}
missing_perms = required_perms - perm_names
assert not missing_perms, f"Missing permissions: {missing_perms}"

app = root.find("application")
assert app is not None, "Missing <application>"
services = {el.get(attr + "name"): el for el in app.findall("service")}
fbs = services.get("com.omnidrop.app.plugin.FloatingBubbleService")
assert fbs is not None, "FloatingBubbleService not registered"
assert fbs.get(attr + "enabled") == "true"
assert fbs.get(attr + "exported") == "false"
assert fbs.get(attr + "foregroundServiceType") == "specialUse"

props = {el.get(attr + "name"): el.get(attr + "value") for el in fbs.findall("property")}
assert props.get("android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE") == "floating_quick_download_bubble"
`;
    const pyRes = spawnSync('python3', ['-c', pyScript], { encoding: 'utf8' });
    assert.equal(
      pyRes.status,
      0,
      `Patched AndroidManifest validation failed: ${pyRes.stderr || pyRes.stdout}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AndroidManifest_snippet.xml includes required Android 13+/14+ permissions and specialUse service declaration', () => {
  const snippet = fs.readFileSync(
    path.join(ROOT, 'app/android-native/AndroidManifest_snippet.xml'),
    'utf8'
  );
  for (const perm of [
    'android.permission.SYSTEM_ALERT_WINDOW',
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.FOREGROUND_SERVICE_SPECIAL_USE',
    'android.permission.POST_NOTIFICATIONS',
    'android.permission.VIBRATE',
    'android.permission.ACCESS_NETWORK_STATE',
  ]) {
    assert.ok(snippet.includes(perm), `AndroidManifest_snippet.xml missing ${perm}`);
  }
  assert.match(snippet, /android:name="com\.omnidrop\.app\.plugin\.FloatingBubbleService"/);
  assert.match(snippet, /android:foregroundServiceType="specialUse"/);
  assert.match(snippet, /android\.app\.PROPERTY_SPECIAL_USE_FGS_SUBTYPE/);
});

test('FloatingBubbleService.kt fixes Android 13+/14+ foreground service startup, receiver flags, and diagnostic logging', () => {
  const svc = fs.readFileSync(
    path.join(ROOT, 'app/android-native/FloatingBubbleService.kt'),
    'utf8'
  );

  // 1. Dynamic receiver uses ContextCompat.RECEIVER_NOT_EXPORTED (Android 14+ requirement)
  assert.match(svc, /ContextCompat\.registerReceiver\(/);
  assert.match(svc, /ContextCompat\.RECEIVER_NOT_EXPORTED/);
  assert.equal(
    /\bregisterReceiver\(screenReceiver,\s*filter\)/.test(svc),
    false,
    'Unflagged registerReceiver(screenReceiver, filter) must not be present'
  );

  // 2. Special-use FGS type used cleanly without fallback to 2-arg startForeground on API 34+
  assert.match(svc, /ServiceInfo\.FOREGROUND_SERVICE_TYPE_SPECIAL_USE/);
  assert.equal(
    /catch\s*\(_:\s*Exception\)\s*\{\s*(?:try\s*\{\s*)?startForeground\(1001/.test(svc),
    false,
    'Must not fall back to untyped startForeground or silently swallow startForeground exceptions'
  );

  // 3. syncService never silently swallows exceptions and returns structured SyncResult
  assert.match(svc, /data class SyncResult\(/);
  assert.match(svc, /fun syncService\(context: Context\): SyncResult/);
  assert.match(svc, /hasOverlayPermission\(/);
  assert.match(svc, /recordStartupDiagnostic\(/);
  assert.match(svc, /sanitizeDiagnosticText\(/);
  assert.match(svc, /isForegroundServiceStartNotAllowed\(/);

  // 4. Foreground notification sets IMMEDIATE behavior and low-priority service category
  assert.match(svc, /NotificationCompat\.FOREGROUND_SERVICE_IMMEDIATE/);
  assert.match(svc, /NotificationCompat\.PRIORITY_LOW/);
  assert.match(svc, /NotificationCompat\.CATEGORY_SERVICE/);

  // 5. Enforces startForegroundService -> startForeground contract on transient/invalid stops
  assert.match(svc, /EXTRA_STARTED_AS_FOREGROUND/);
  assert.match(svc, /promoteToForeground\("onStartCommand\.transientStop"\)/);
  assert.match(svc, /promoteToForeground\("onStartCommand\.missingOverlayStop"\)/);

  // 6. Overlay views mark attached only after WindowManager.addView succeeds
  assert.match(svc, /isTabViewAttached = true/);
  assert.match(svc, /isPanelOverlayAttached = true/);
  assert.match(svc, /@Volatile var instance: FloatingBubbleService\? = null/);
});

test('VideoDownloaderPlugin.kt and QuickTileService.kt propagate syncService startup failures instead of masking them', () => {
  const pluginKt = fs.readFileSync(
    path.join(ROOT, 'app/android-native/VideoDownloaderPlugin.kt'),
    'utf8'
  );
  assert.match(pluginKt, /val syncRes = FloatingBubbleService\.syncService\(ctx\)/);
  assert.match(pluginKt, /if \(!syncRes\.started\)/);
  assert.match(pluginKt, /call\.reject\(syncRes\.errorMessage/);
  assert.match(pluginKt, /FloatingBubbleService\.isHealthyRunning\(\)/);

  const tileKt = fs.readFileSync(
    path.join(ROOT, 'app/android-native/QuickTileService.kt'),
    'utf8'
  );
  assert.match(tileKt, /FloatingBubbleService\.isHealthyRunning\(\)/);
  assert.match(tileKt, /val syncRes = FloatingBubbleService\.syncService\(this\)/);
  assert.match(tileKt, /if \(newState && !syncRes\.started\)/);
  assert.match(tileKt, /Tile\.STATE_INACTIVE/);
});
