// Guest session with a disk cache.
//
// Aomi's anonymous sign-in is rate-limited per IP, so creating a new guest user
// on every run makes repeated runs fail with HTTP 429. This provider signs in
// once, keeps the bearer token in a gitignored file, and reuses it. A 401 during
// a run clears the cache and forces one fresh sign-in.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CACHE_FILE = process.env.AOMI_GUEST_CACHE ?? path.resolve(here, "../.aomi-guest.json");

function readCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8"));
    if (typeof raw?.token === "string" && raw.token) {
      return { token: raw.token, identity: raw.identity ?? null };
    }
  } catch {
    // Missing or corrupt cache is the same as no cache.
  }
  return null;
}

function writeCache(token, identity) {
  try {
    fs.writeFileSync(CACHE_FILE, JSON.stringify({ token, identity }, null, 2), { mode: 0o600 });
  } catch (error) {
    // A cache miss only costs a sign-in, so a read-only disk is not fatal.
    console.error(`guest cache not written: ${String(error)}`);
  }
}

async function signIn(baseUrl) {
  const origin = baseUrl.replace(/\/+$/, "");
  const response = await fetch(`${origin}/api/auth/sign-in/anonymous`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: "{}",
  });

  if (!response.ok) {
    throw new Error(`Aomi guest sign-in failed with HTTP ${response.status} at ${origin} (/api/auth/sign-in/anonymous).`);
  }

  const body = await response.json().catch(() => null);
  const token = body?.token ?? response.headers.get("set-auth-token");
  if (!token) throw new Error("Aomi guest sign-in returned no bearer session");

  return { token, identity: body?.user?.id ?? null };
}

export function createCachedGuestSession(baseUrl) {
  const cached = readCache();
  let token = cached?.token ?? null;
  let identity = cached?.identity ?? null;

  const provider = async (options = {}) => {
    if (token && !options.forceRefresh) return token;

    const next = await signIn(baseUrl);
    token = next.token;
    identity = next.identity;
    writeCache(token, identity);
    return token;
  };

  provider.clear = () => {
    token = null;
    identity = null;
    try {
      fs.rmSync(CACHE_FILE, { force: true });
    } catch {
      // Nothing to do: an unwritable cache simply means the next run signs in.
    }
  };

  provider.prepare = async () => {
    await provider();
  };

  provider.getIdentity = () => identity;

  provider.cacheFile = CACHE_FILE;
  provider.hasCachedToken = () => Boolean(cached?.token);

  return provider;
}
