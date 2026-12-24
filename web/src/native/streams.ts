import { Capacitor, CapacitorHttp } from "@capacitor/core";
import { DEFAULT_CLIENTS, directAudio, fetchRemoteClients, validClients, type DirectAudio } from "../../../server/src/directAudio";
import { msg, tr } from "../../../server/src/i18n";
import { getLang } from "../i18n";
import { ApiError } from "../lib/apiTypes";
import { config } from "./shims/config";
import { nativeResolverAvailable, resolveNatively } from "./ytplayer";

/**
 * Resolves a track's audio on the phone, the job yt-dlp does on the server. On iOS the app's native side asks first
 * (ios/App/App/GaanlyYouTube.swift); otherwise, and as iOS's fallback, the audio comes straight from YouTube's API
 * (server/src/directAudio.ts). Each platform's list of clients can be updated remotely (mobile/streaming.json); the
 * last one received is kept.
 */

const ios = Capacitor.getPlatform() === "ios";
// On iOS VISIONOS is bot-checked from the web view while the IOS client still answers; Android uses the client
// yt-dlp itself relies on.
const PLATFORM_CLIENTS = ios ? ["IOS", "VISIONOS"] : DEFAULT_CLIENTS;
const REMOTE_KEY = ios ? "ios" : "clients";
const CLIENTS_KEY = ios ? "gaanly:stream-clients-ios" : "gaanly:stream-clients";

const cache = new Map<string, DirectAudio>();
const inflight = new Map<string, Promise<DirectAudio>>();

function storedClients(): string[] {
  try {
    return validClients(JSON.parse(localStorage.getItem(CLIENTS_KEY) ?? "null")) ?? PLATFORM_CLIENTS;
  } catch {
    return PLATFORM_CLIENTS;
  }
}

let clients = storedClients();

// Pick up a newer client list in the background; the stored one (or the default) is used meanwhile.
void fetchRemoteClients(REMOTE_KEY).then((remote) => {
  if (!remote) return;
  clients = remote;
  try {
    localStorage.setItem(CLIENTS_KEY, JSON.stringify(remote));
  } catch {
    /* storage unavailable: keep it for this session */
  }
});

/** iOS: the native resolver, or null to fall back to the in-app clients. */
async function resolveOnIos(id: string): Promise<DirectAudio | null> {
  if (!nativeResolverAvailable()) return null;
  try {
    const r = await resolveNatively(id, getLang() === "pt-BR" ? "pt-BR" : "en", config.location);
    if (r.error || !r.url) return null;
    const expire = Number(new URL(r.url).searchParams.get("expire")) * 1000;
    return {
      url: r.url,
      mime: r.mime || "audio/mp4",
      title: r.title,
      duration: r.duration,
      expiresAt: expire || Date.now() + 3 * 3600_000,
    };
  } catch {
    return null;
  }
}

// More clients to fall back on when the configured ones give a link that YouTube then refuses to serve.
const EXTRA_CLIENTS = ["TV", "IOS", "WEB_EMBEDDED"];
const cacheClient = new Map<string, string>();
const bad = new Map<string, Set<string>>();

/** True when YouTube really hands out bytes at this URL (a 2-byte ranged request). */
async function serves(url: string): Promise<boolean> {
  if (Capacitor.getPlatform() !== "android") return true;
  try {
    const r = await Promise.race([
      CapacitorHttp.request({ url, method: "GET", headers: { Range: "bytes=0-1", "User-Agent": "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip" }, responseType: "blob" }),
      new Promise<never>((_, no) => setTimeout(() => no(new Error("slow")), 6000)),
    ]);
    return r.status === 200 || r.status === 206;
  } catch {
    return true; // can't tell: don't throw a possibly good link away
  }
}

async function resolve(id: string): Promise<DirectAudio> {
  const native = await resolveOnIos(id);
  if (native) {
    cache.set(id, native);
    return native;
  }
  const skip = bad.get(id) ?? new Set<string>();
  const order = [...clients, ...EXTRA_CLIENTS.filter((c) => !clients.includes(c))];
  const ranked = [...order.filter((c) => !skip.has(c)), ...order.filter((c) => skip.has(c))];
  let reason = "";
  let firstUnchecked: { r: DirectAudio; c: string } | null = null;
  for (const c of ranked) {
    try {
      const r = await directAudio(id, [c], getLang());
      if (await serves(r.url)) {
        cache.set(id, r);
        cacheClient.set(id, c);
        return r;
      }
      firstUnchecked ??= { r, c };
    } catch (e) {
      reason = (e as Error).message || reason;
    }
  }
  if (firstUnchecked) {
    cache.set(id, firstUnchecked.r);
    cacheClient.set(id, firstUnchecked.c);
    return firstUnchecked.r;
  }
  throw new ApiError(404, reason || tr(getLang(), msg("noAudio")));
}

/** A track's stream, from cache while its URL is still good for a minute or more. */
export function resolveAudio(id: string): Promise<DirectAudio> {
  const hit = cache.get(id);
  if (hit && hit.expiresAt - Date.now() > 60_000) return Promise.resolve(hit);
  let job = inflight.get(id);
  if (!job) {
    job = resolve(id).finally(() => inflight.delete(id));
    inflight.set(id, job);
  }
  return job;
}

/** Songs whose direct link the player refused: the next try downloads the audio through Android's own HTTP stack. */
const failedIds = new Set<string>();
const PREFER = "gaanly:preferFile";
/** Once one direct link has failed on this phone, every song goes through the downloader straight away. */
export const hasFailed = (id: string) => {
  if (failedIds.has(id)) return true;
  try {
    return localStorage.getItem(PREFER) === "1";
  } catch {
    return false;
  }
};

/** Forgets the stream behind a URL that stopped working, so the next try resolves a fresh one. */
export function forgetUrl(url: string) {
  for (const [id, r] of cache) {
    if (r.url !== url) continue;
    cache.delete(id);
    failedIds.add(id);
    try {
      localStorage.setItem(PREFER, "1");
    } catch {
      /* ignore */
    }
    const c = cacheClient.get(id);
    if (c) bad.set(id, (bad.get(id) ?? new Set()).add(c));
  }
}
