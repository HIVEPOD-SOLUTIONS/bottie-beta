import { NextRequest, NextResponse } from "next/server";
import { resolveAppVersion } from "@/lib/app-version";
import { getServerEnv } from "@/lib/server-env";

/**
 * GET /api/app-version?code=703 — whether this Android build may keep running (see src/lib/app-version.ts).
 *
 * Public on purpose: the app asks before anyone has signed in, and a build that is too old to sign in is exactly the one that
 * must be told to update. It returns only version numbers and a store link, nothing about any user.
 */
export async function GET(req: NextRequest) {
  const raw = req.nextUrl.searchParams.get("code");
  const code = raw !== null && /^[0-9]{1,9}$/.test(raw) ? Number(raw) : null;

  const info = resolveAppVersion(
    {
      min: getServerEnv("APP_MIN_VERSION_CODE"),
      latest: getServerEnv("APP_LATEST_VERSION_CODE"),
      name: getServerEnv("APP_LATEST_VERSION_NAME"),
      message: getServerEnv("APP_UPDATE_MESSAGE"),
      storeUrl: getServerEnv("APP_STORE_URL"),
    },
    code,
  );

  // A short cache keeps launches cheap, and a changed number still reaches everyone within minutes.
  return NextResponse.json(info, { headers: { "Cache-Control": "public, max-age=120, s-maxage=120" } });
}
