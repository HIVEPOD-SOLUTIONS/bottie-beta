/**
 * Which versions of the Android app may keep running. The app asks on launch (GET /api/app-version?code=<versionCode>) and shows
 * either nothing, a dismissible "update available" banner, or a full-screen "update required" screen that only leads to the store.
 * Numbers are Android version codes (the build number, e.g. 703 for 6.1.1), set in the host's environment so a critical update can
 * be forced without shipping a new app:
 *
 *   APP_LATEST_VERSION_CODE   newest build in the store; older builds get the banner (0 = never prompt)
 *   APP_MIN_VERSION_CODE      oldest build still allowed; older builds must update (0 = never force)
 *   APP_LATEST_VERSION_NAME   shown to the user, e.g. "6.2.0"
 *   APP_UPDATE_MESSAGE        optional line shown under the title (what is new, or why the update is required)
 *   APP_STORE_URL             where the button goes (default: the Play listing)
 */

export const DEFAULT_STORE_URL = "https://play.google.com/store/apps/details?id=com.bluvfi.xyz";

export type UpdateStatus = "ok" | "optional" | "required";

export interface AppVersionInfo {
  /** What this build should do. "ok" when no code was sent. */
  status: UpdateStatus;
  minVersionCode: number;
  latestVersionCode: number;
  latestVersionName: string | null;
  message: string | null;
  storeUrl: string;
}

/** A whole number >= 0 from an environment value; anything else (unset, "abc", negative) is 0, which switches that prompt off. */
export function parseVersionCode(value: string | undefined): number {
  if (value === undefined) return 0;
  const n = Number(value.trim());
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** Only an https link may be sent to the app to open (a bad env value must never become some other kind of link). */
export function safeStoreUrl(value: string | undefined): string {
  const v = value?.trim();
  if (!v) return DEFAULT_STORE_URL;
  try {
    const u = new URL(v);
    return u.protocol === "https:" ? u.toString() : DEFAULT_STORE_URL;
  } catch {
    return DEFAULT_STORE_URL;
  }
}

export function resolveAppVersion(
  env: { min?: string; latest?: string; name?: string; message?: string; storeUrl?: string },
  code: number | null,
): AppVersionInfo {
  const minVersionCode = parseVersionCode(env.min);
  // The latest can never be older than the minimum, or "required" builds would be told nothing newer exists.
  const latestVersionCode = Math.max(parseVersionCode(env.latest), minVersionCode);
  let status: UpdateStatus = "ok";
  if (code !== null && Number.isInteger(code) && code > 0) {
    if (minVersionCode > 0 && code < minVersionCode) status = "required";
    else if (latestVersionCode > 0 && code < latestVersionCode) status = "optional";
  }
  return {
    status,
    minVersionCode,
    latestVersionCode,
    latestVersionName: env.name?.trim().slice(0, 40) || null,
    message: env.message?.trim().slice(0, 300) || null,
    storeUrl: safeStoreUrl(env.storeUrl),
  };
}
