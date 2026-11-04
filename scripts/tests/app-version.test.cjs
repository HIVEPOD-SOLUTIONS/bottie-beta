/**
 * The app-update check (src/lib/app-version.ts and GET /api/app-version): which builds keep running, which see a banner, which must
 * update; bad configuration switches the prompt off instead of locking anyone out; the store link can only be https.
 *
 *     node scripts/tests/app-version.test.cjs
 */
const { makeLoader, reporter } = require("./_harness.cjs");
const { check, finish } = reporter();

const env = {};
const load = makeLoader({
  "next/server": { NextResponse: { json: (body, init) => ({ body, headers: (init && init.headers) || {} }) } },
  "@/lib/server-env": { getServerEnv: (n) => env[n] },
});
const v = load("src/lib/app-version.ts");
const { GET } = load("src/app/api/app-version/route.ts");

const r = (e, code) => v.resolveAppVersion(e, code);

check("nothing configured: every build is fine, nobody is prompted", r({}, 703).status === "ok" && r({}, 1).status === "ok");
check("a build older than the latest gets the optional banner", r({ latest: "710" }, 703).status === "optional");
check("the latest build and newer ones are fine", r({ latest: "710" }, 710).status === "ok" && r({ latest: "710" }, 800).status === "ok");
check("a build older than the minimum must update", r({ min: "705", latest: "710" }, 703).status === "required");
check("the minimum itself is allowed (but still gets the banner while older than latest)", r({ min: "705", latest: "710" }, 705).status === "optional");
check("a minimum with no latest still forces, and the latest is never below the minimum", r({ min: "705" }, 700).status === "required" && r({ min: "705" }, 700).latestVersionCode === 705);
check("no code sent: status stays ok (the numbers are still returned)", r({ min: "705", latest: "710" }, null).status === "ok" && r({ min: "705", latest: "710" }, null).minVersionCode === 705);
check("junk configuration turns the prompt off rather than locking users out", r({ min: "abc", latest: "-5" }, 1).status === "ok" && r({ min: "1.5" }, 1).status === "ok" && r({ min: "" }, 1).status === "ok");
check("a zero code or fractional code is treated as unknown", r({ min: "705" }, 0).status === "ok");

check("store link: the default is the Play listing", v.safeStoreUrl(undefined) === v.DEFAULT_STORE_URL && v.DEFAULT_STORE_URL.includes("id=com.bluvfi.xyz"));
check("store link: an https link is allowed", v.safeStoreUrl("https://play.google.com/store/apps/details?id=com.bluvfi.xyz").startsWith("https://play.google.com/"));
check("store link: javascript:, http: and market: links fall back to the default", ["javascript:alert(1)", "http://example.com", "market://details?id=x", "not a url"].every((u) => v.safeStoreUrl(u) === v.DEFAULT_STORE_URL));
check("name and message are trimmed and bounded", r({ name: "  6.2.0 ", message: "x".repeat(900) }, 1).latestVersionName === "6.2.0" && r({ message: "x".repeat(900) }, 1).message.length === 300);

const call = async (code) => GET({ nextUrl: { searchParams: new URLSearchParams(code === undefined ? "" : "code=" + code) } });
Object.assign(env, { APP_MIN_VERSION_CODE: "705", APP_LATEST_VERSION_CODE: "710", APP_LATEST_VERSION_NAME: "6.2.0" });
(async () => {
  const old = await call("703");
  check("route: an old build is told 'required' with the store link", old.body.status === "required" && old.body.latestVersionName === "6.2.0" && old.body.storeUrl.startsWith("https://"));
  check("route: a current build is 'ok'", (await call("710")).body.status === "ok");
  check("route: a missing or malformed code is 'ok' (never locks anyone out)", (await call()).body.status === "ok" && (await call("abc")).body.status === "ok" && (await call("1;drop")).body.status === "ok" && (await call("99999999999")).body.status === "ok");
  check("route: the answer is cacheable for a couple of minutes", /max-age=120/.test(old.headers["Cache-Control"]));
  check("route: it exposes no secrets, only the six version fields", Object.keys(old.body).sort().join(",") === "latestVersionCode,latestVersionName,message,minVersionCode,status,storeUrl");
  finish();
})();
