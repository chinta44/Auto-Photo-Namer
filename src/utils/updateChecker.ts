import { Capacitor } from '@capacitor/core';
import { App as CapacitorApp } from '@capacitor/app';
import { APP_VERSION } from '../version';

// Fallback for the web build (and if the native info is somehow unavailable):
// the version compiled into the JS bundle. On Android the source of truth is the
// INSTALLED app's versionName (read via @capacitor/app), so a stale bundled
// version.ts can no longer fool the update check.
export const CURRENT_APP_VERSION = APP_VERSION;

/** The version of the actually installed app (Android versionName); APP_VERSION elsewhere. */
export async function getInstalledVersion(): Promise<string> {
  if (Capacitor.isNativePlatform()) {
    try {
      const info = await CapacitorApp.getInfo();
      if (info?.version) return info.version;
    } catch (err) {
      console.warn('[SmartName][UpdateCheck] Could not read installed app info:', err);
    }
  }
  return APP_VERSION;
}

const GITHUB_REPO = 'chinta44/Auto-Photo-Namer';

export interface UpdateInfo {
  available: boolean;
  /** The installed app's version that the check compared against. */
  currentVersion?: string;
  latestVersion?: string;
  downloadUrl?: string;
  releaseNotes?: string;
  releaseUrl?: string;
}

function parseVersion(v: string): number[] {
  return v
    .replace(/^v/i, '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
}

function isNewer(latest: string, current: string): boolean {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
}

/**
 * Checks GitHub Releases for a newer version than what's currently
 * installed. Only meaningful for the native Android app — the web version
 * is always up to date via Render's own deployment, so this is a no-op there.
 */
export async function checkForAppUpdate(): Promise<UpdateInfo> {
  if (!Capacitor.isNativePlatform()) {
    return { available: false };
  }

  const currentVersion = await getInstalledVersion();

  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) return { available: false, currentVersion };

    const data = await res.json();
    const latestVersion = String(data.tag_name || '').replace(/^v/i, '');
    const apkAsset = (data.assets || []).find((a: any) => a.name?.toLowerCase().endsWith('.apk'));

    if (latestVersion && apkAsset && isNewer(latestVersion, currentVersion)) {
      return {
        available: true,
        currentVersion,
        latestVersion,
        downloadUrl: apkAsset.browser_download_url,
        releaseNotes: data.body || '',
        releaseUrl: data.html_url,
      };
    }
    return { available: false, currentVersion };
  } catch (err) {
    console.warn('[SmartName][UpdateCheck] Failed to check for updates:', err);
    return { available: false, currentVersion };
  }
}
