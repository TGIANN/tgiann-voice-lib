// Where finished recordings end up when a consumer wants a hosted url instead
// of a file in its own folder: kept on this server (served over the cfx web
// endpoint), posted to a Discord webhook, or uploaded to Fivemanage.

import fs from "node:fs";
import path from "node:path";
import https from "node:https";

export type StorageType = "server" | "webhook" | "fivemanage";

/** Mirrors config.storage of the resource: `type` picks which block is used. */
export interface StorageConfig {
  type: StorageType;
  /** Files stay on this server and are streamed to players over the game connection. */
  server: { transferBps: number };
  /** Files are posted to a Discord webhook. */
  webhook: { url: string };
  /** Files are uploaded to Fivemanage. */
  fivemanage: { api: string };
}

export type StoreResult = { url: string; error?: undefined } | { url?: undefined; error: string };

const RECORDINGS_DIR = "recordings";
const UPLOAD_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 120_000;
const CONTENT_TYPE = "application/octet-stream";

interface HttpResponse {
  status: number;
  body: string;
}

function request(url: string, method: "GET" | "POST", headers: Record<string, string | number>, body?: Buffer): Promise<HttpResponse> {
  return new Promise((resolve) => {
    const target = new URL(url);
    const req = https.request(
      { hostname: target.hostname, port: target.port || undefined, path: target.pathname + target.search, method, headers },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve({ status: res.statusCode || 0, body: data }));
      },
    );
    req.on("error", (err) => resolve({ status: 0, body: String(err) }));
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error("timeout")));
    if (body) req.write(body);
    req.end();
  });
}

function multipart(fieldName: string, filename: string, data: Buffer, extraFields: Record<string, string> = {}): { body: Buffer; contentType: string } {
  const boundary = "----tgiannvoice" + Date.now().toString(16);
  const parts: Buffer[] = [];
  for (const [name, value] of Object.entries(extraFields)) {
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  parts.push(
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${CONTENT_TYPE}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  );
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

async function postWithRetry(url: string, filename: string, data: Buffer, fieldName: string, extraFields: Record<string, string>, headers: Record<string, string>, pickUrl: (json: unknown) => string | null): Promise<StoreResult> {
  let last = "";
  for (let attempt = 1; attempt <= UPLOAD_ATTEMPTS; attempt++) {
    const { body, contentType } = multipart(fieldName, filename, data, extraFields);
    const res = await request(url, "POST", { ...headers, "Content-Type": contentType, "Content-Length": body.length, "User-Agent": "tgiann-voice-lib/1.0" }, body);
    if (res.status >= 200 && res.status < 300) {
      let hosted: string | null = null;
      try {
        hosted = pickUrl(JSON.parse(res.body));
      } catch {
        /* non-json response */
      }
      return hosted ? { url: hosted } : { error: "response has no file url" };
    }
    last = `HTTP ${res.status}: ${res.body.slice(0, 150)}`;
    await new Promise((r) => setTimeout(r, attempt * 700));
  }
  return { error: `${last} after ${UPLOAD_ATTEMPTS} attempts` };
}

/** Folder of one consumer inside this resource, created on demand. */
function localDir(libResource: string, consumer: string): string | null {
  const base = GetResourcePath(libResource);
  if (!base) return null;
  const dir = path.join(path.resolve(base), RECORDINGS_DIR, consumer);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Stores a finished voice file for `consumer` under `filename`, resolves with the hosted url. Missing or unknown type = "server". */
export async function storeVoiceFile(cfg: StorageConfig | undefined, libResource: string, consumer: string, filename: string, data: Buffer): Promise<StoreResult> {
  if (cfg?.type === "webhook") {
    const webhook = String(cfg.webhook?.url ?? "");
    if (!webhook) return { error: "config.storage.webhook.url is empty" };
    const url = webhook + (webhook.includes("?") ? "&wait=true" : "?wait=true");
    return postWithRetry(url, filename, data, "files[0]", { payload_json: "{}" }, {}, (json) => {
      const j = json as { attachments?: { url?: string }[]; url?: string };
      return j.attachments?.[0]?.url ?? j.url ?? null;
    });
  }

  if (cfg?.type === "fivemanage") {
    const api = String(cfg.fivemanage?.api ?? "");
    if (!api) return { error: "config.storage.fivemanage.api is empty" };
    const presign = await request("https://fmapi.net/api/v2/presigned-url?fileType=video", "GET", { Authorization: api });
    let presignedUrl: string | null = null;
    try {
      const j = JSON.parse(presign.body) as { status?: string; data?: { presignedUrl?: string } };
      presignedUrl = j.status === "ok" ? (j.data?.presignedUrl ?? null) : null;
    } catch {
      /* non-json */
    }
    if (!presignedUrl) return { error: `fivemanage presigned-url failed (HTTP ${presign.status})` };
    return postWithRetry(presignedUrl, filename, data, "file", {}, {}, (json) => {
      const j = json as { data?: { url?: string }; url?: string };
      return j.data?.url ?? j.url ?? null;
    });
  }

  const dir = localDir(libResource, consumer);
  if (!dir) return { error: "resource path unavailable" };
  try {
    fs.writeFileSync(path.join(dir, filename), data);
  } catch (err) {
    return { error: `write failed: ${err}` };
  }
  // Not a web address: consumers hand it back to SendStoredVoiceToClient
  return { url: `/${libResource}/${RECORDINGS_DIR}/${consumer}/${filename}` };
}

/** Resolves a "server" url of `consumer` to the file on disk, null when it is not one. */
export function storedVoicePath(libResource: string, consumer: string, url: string): string | null {
  const marker = `/${libResource}/${RECORDINGS_DIR}/${consumer}/`;
  const at = url.indexOf(marker);
  if (at === -1) return null;
  const filename = url.slice(at + marker.length);
  if (!/^[\w.-]+$/.test(filename)) return null;
  const dir = localDir(libResource, consumer);
  return dir ? path.join(dir, filename) : null;
}

/** Reads a "server" recording, null when missing or not one. */
export function readStoredVoice(libResource: string, consumer: string, url: string): Buffer | null {
  const file = storedVoicePath(libResource, consumer, url);
  if (!file) return null;
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

/** Removes a "server" recording by its url; other storages keep their files. */
export function deleteStoredVoice(libResource: string, consumer: string, url: string): boolean {
  const file = storedVoicePath(libResource, consumer, url);
  if (!file) return false;
  try {
    fs.unlinkSync(file);
    return true;
  } catch {
    return false;
  }
}

/** Consumer supplied names become one safe path segment ending in .bcv. */
export function safeFilename(raw: unknown, fallback: string): string {
  let name = typeof raw === "string" ? raw.replace(/[^\w.-]/g, "_").replace(/^\.+/, "") : "";
  if (!name) name = fallback;
  if (!name.endsWith(".bcv")) name += ".bcv";
  return name.slice(-120);
}
