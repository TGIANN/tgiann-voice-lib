// tgiann-voice-lib — proximity voice capture (bundled Node.js server_script).
//
// Connects to the FXServer embedded Mumble server, decodes the Opus stream
// of everyone talking and keeps the voices of players near a target as
// timestamped segments in memory. Nothing is ever written into a consumer's
// folder: a finished capture is either stored by the lib (config.storage) and
// handed back as a url, or streamed straight to a client. Exports:
//
//   exports["tgiann-voice-lib"]:StartVoiceCapture(targetSrc, radius, bitrate?, extraSources?) -- opus bps, default 12000; extraSources = players captured regardless of distance (phone call parties)
//   exports["tgiann-voice-lib"]:SetVoiceCaptureSources(targetSrc, extraSources) -- replaces the distance-independent set of a running capture
//   exports["tgiann-voice-lib"]:StopVoiceCapture(targetSrc) -- discards the capture
//   exports["tgiann-voice-lib"]:StoreVoiceCapture(targetSrc, fileName, cb) -- stops and stores per config.storage.type (server / webhook / fivemanage); cb(url | nil, durationMs, err | nil). "server" urls are paths ("/tgiann-voice-lib/recordings/..."), played through SendStoredVoiceToClient
//   exports["tgiann-voice-lib"]:SendVoiceCaptureToClient(targetSrc, viewerSrc, eventName, bps?) -- stops and streams the file (base64) to a client over a latent event; false = no capture was running
//   exports["tgiann-voice-lib"]:SendStoredVoiceToClient(viewerSrc, url, eventName) -- streams a "server" recording of the caller to a client (config.storage.server.transferBps); false = not one / missing
//   exports["tgiann-voice-lib"]:DeleteStoredVoice(url) -- removes a recording stored with type "server" (caller's own only)
//
// Voice file layout (v2, segments are Ogg Opus blobs the browser decodes natively):
//   "BCV2" | uint32 segCount
//   segCount * ( uint32 tMs | uint16 speakerId | uint32 byteLen )
//   Ogg Opus data of all segments back to back
//
// server.cfg must contain: set mumble_allowExternalConnections true
// The Mumble connection only stays open while at least one capture runs.

import OpusScript from "opusscript";
import { MumbleClient, type MumbleAudioEvent } from "./mumble-client";
import { deleteStoredVoice, readStoredVoice, safeFilename, storeVoiceFile, type StorageConfig } from "./storage";
import { cfgWasRefused, findMumblePort } from "./mumble-port";

const RESOURCE_NAME = GetCurrentResourceName();

const PROXIMITY_POLL_MS = 750;
const SEGMENT_GAP_MS = 300; // silence longer than this starts a new segment
const OUT_SAMPLE_RATE = 24000; // mumble opus is 48k mono, we keep every 2nd sample
const DEFAULT_LATENT_BPS = 2_000_000;

// Segments are re-encoded to low bitrate mono Opus in an Ogg container, the
// browser decodes that natively. 12 kbps VOIP keeps speech clear, size first.
const DEFAULT_VOICE_BITRATE = 12000;
const MIN_VOICE_BITRATE = 6000;
const MAX_VOICE_BITRATE = 128000;
const FRAME_SAMPLES = 480; // 20ms at 24k
const FRAME_SAMPLES_48K = 960; // same frame in ogg granule units (always 48k)
const PRE_SKIP = 312; // libopus encoder lookahead at 48k
const OPUS_SET_BITRATE = 4002;

interface VoiceConfig {
  mumbleHost: string;
  /** "auto": the game port from server.cfg, else the first open port of 30120-30130. */
  mumblePort: number | "auto";
  storage: StorageConfig;
}

interface ActiveSegment {
  t: number;
  samples: number;
  chunks: Buffer[];
}

interface ClosedSegment {
  t: number;
  speaker: number;
  ogg: Buffer;
}

interface CaptureSession {
  target: number;
  radius: number;
  bitrate: number;
  startedAt: number;
  /** Captured wherever they are (call participants); merged with the nearby set every poll. */
  extra: Set<number>;
  allowed: Set<number>;
  segments: ClosedSegment[];
  active: Map<number, ActiveSegment>;
  poll: ReturnType<typeof setInterval> | null;
}

function log(msg: string) {
  console.log(`^3[${RESOURCE_NAME}]^0 ${msg}`);
}

// The resource calling an export; stored recordings are kept per caller.
function callerResource(): string | null {
  return GetInvokingResource() || null;
}

function coordsOf(ped: number): { x: number; y: number; z: number } {
  const c = GetEntityCoords(ped) as unknown;
  if (Array.isArray(c)) return { x: c[0], y: c[1], z: c[2] };
  return c as { x: number; y: number; z: number };
}

// GetPlayers() is a Lua-only helper, rebuild it from real natives
function getAllPlayers(): string[] {
  const players: string[] = [];
  const count = GetNumPlayerIndices();
  for (let i = 0; i < count; i++) players.push(GetPlayerFromIndex(i));
  return players;
}

function computeNearby(targetId: number, radius: number): Set<number> {
  const result = new Set<number>([targetId]);
  const targetPed = GetPlayerPed(String(targetId));
  if (!targetPed || targetPed === 0) return result;
  const tc = coordsOf(targetPed);
  for (const raw of getAllPlayers()) {
    const sid = parseInt(raw, 10);
    if (!Number.isFinite(sid) || sid === targetId) continue;
    const ped = GetPlayerPed(raw);
    if (!ped || ped === 0) continue;
    const c = coordsOf(ped);
    const dx = c.x - tc.x;
    const dy = c.y - tc.y;
    const dz = c.z - tc.z;
    if (Math.sqrt(dx * dx + dy * dy + dz * dz) <= radius) result.add(sid);
  }
  return result;
}

let voiceConfig: VoiceConfig | null = null;
let mumble: MumbleClient | null = null;
const decoders = new Map<number, OpusScript>(); // mumble session -> decoder
const sessions = new Map<number, CaptureSession>(); // targetSrc -> capture

function getDecoder(session: number): OpusScript {
  let d = decoders.get(session);
  if (!d) {
    // wasm build reads opusscript_native_wasm.wasm next to the bundle, build copies it there
    d = new OpusScript(48000, 1, OpusScript.Application.VOIP);
    decoders.set(session, d);
  }
  return d;
}

function teardownMumble() {
  if (mumble) {
    mumble.disconnect();
    mumble = null;
  }
  for (const d of decoders.values()) {
    try {
      d.delete();
    } catch {
      /* already broken */
    }
  }
  decoders.clear();
}

let autoPort: number | null = null;
let findingPort = false;
let cfgHintShown = false;

/** The configured port, or the auto one (looked up once, again after a failed connect). */
function mumblePort(): number | null {
  if (!voiceConfig) return null;
  if (typeof voiceConfig.mumblePort === "number") return voiceConfig.mumblePort;
  if (autoPort !== null) return autoPort;
  if (findingPort) return null;
  findingPort = true;
  const host = voiceConfig.mumbleHost;
  findMumblePort(host)
    .catch(() => null)
    .then((found) => {
      findingPort = false;
      if (cfgWasRefused() && !cfgHintShown) {
        cfgHintShown = true;
        log(`^3server.cfg can not be read (FXServer file permissions), so the Mumble port is looked up on ports 30120-30130. Write your server port in tgiann-voice-lib/config.lua to skip this, e.g. config.mumblePort = 30120^0`);
      }
      if (!found) {
        log(`^1No Mumble port found on ${host} (server.cfg endpoint_add_tcp, 30120-30130), write your server port in tgiann-voice-lib/config.lua, e.g. config.mumblePort = 30120^0`);
        if (sessions.size > 0) setTimeout(() => ensureMumble(), 5000);
        return;
      }
      autoPort = found.port;
      log(`Mumble port ${found.port} (${found.from})`);
      ensureMumble();
    });
  return null;
}

function ensureMumble() {
  if (mumble || !voiceConfig) return;
  const port = mumblePort();
  if (port === null) return;
  const client = new MumbleClient({
    host: voiceConfig.mumbleHost,
    port,
    username: `${RESOURCE_NAME}-capture`,
  });
  mumble = client;

  client.on("audio", (event: MumbleAudioEvent) => {
    handleAudio(event.session, event.serverId, event.opusFrame);
  });
  client.on("reject", (reason: string) => {
    log(
      `^1Mumble rejected the connection: ${reason}^0 (is mumble_allowExternalConnections true?)`,
    );
  });
  client.on("close", () => {
    decoders.clear();
    if (mumble === client) mumble = null;
    if (sessions.size > 0) setTimeout(() => ensureMumble(), 2000);
  });

  client.connect().catch((err: unknown) => {
    log(`^1Mumble connect error: ${err}^0`);
    mumble = null;
    autoPort = null;
    if (sessions.size > 0) setTimeout(() => ensureMumble(), 2000);
  });
}

// ---- Ogg Opus muxing (RFC 7845), enough for the browser's decodeAudioData ----

const OGG_CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = (i << 24) >>> 0;
    for (let j = 0; j < 8; j++) {
      r = (r & 0x80000000 ? ((r << 1) ^ 0x04c11db7) : r << 1) >>> 0;
    }
    table[i] = r;
  }
  return table;
})();

function oggCrc(buf: Buffer): number {
  let crc = 0;
  for (let i = 0; i < buf.length; i++) {
    crc = (((crc << 8) >>> 0) ^ OGG_CRC_TABLE[((crc >>> 24) ^ buf[i]) & 0xff]) >>> 0;
  }
  return crc;
}

function oggPage(
  headerType: number,
  granule: number,
  seq: number,
  packets: Buffer[],
): Buffer {
  const lacing: number[] = [];
  for (const p of packets) {
    let n = p.length;
    while (n >= 255) {
      lacing.push(255);
      n -= 255;
    }
    lacing.push(n);
  }
  const header = Buffer.alloc(27 + lacing.length);
  header.write("OggS", 0, "ascii");
  header[5] = headerType;
  header.writeUInt32LE(granule >>> 0, 6);
  header.writeUInt32LE(Math.floor(granule / 4294967296), 10);
  header.writeUInt32LE(1, 14); // stream serial
  header.writeUInt32LE(seq, 18);
  header[26] = lacing.length;
  for (let i = 0; i < lacing.length; i++) header[27 + i] = lacing[i];
  const page = Buffer.concat([header, ...packets]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

// totalSamples48k drives the final granule so the zero padding of the last
// encoder frame gets trimmed by the decoder
function oggOpusMux(packets: Buffer[], totalSamples48k: number): Buffer {
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "ascii");
  head[8] = 1; // version
  head[9] = 1; // channels
  head.writeUInt16LE(PRE_SKIP, 10);
  head.writeUInt32LE(OUT_SAMPLE_RATE, 12);

  const vendor = "tgiann-voice-lib";
  const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
  tags.write("OpusTags", 0, "ascii");
  tags.writeUInt32LE(vendor.length, 8);
  tags.write(vendor, 12, "ascii");

  const pages: Buffer[] = [oggPage(0x02, 0, 0, [head]), oggPage(0x00, 0, 1, [tags])];
  const packetsPerPage = 50; // one second of audio per page
  let seq = 2;
  let granule = PRE_SKIP;
  for (let i = 0; i < packets.length; i += packetsPerPage) {
    const slice = packets.slice(i, i + packetsPerPage);
    const last = i + packetsPerPage >= packets.length;
    granule = last ? PRE_SKIP + totalSamples48k : granule + slice.length * FRAME_SAMPLES_48K;
    pages.push(oggPage(last ? 0x04 : 0x00, granule, seq++, slice));
  }
  return Buffer.concat(pages);
}

// Fresh encoder per segment: clean prediction state, no bleed between speakers.
// Runs synchronously at segment close, segments are short (300ms gap cuts them).
function encodeSegment(pcm: Buffer, bitrate: number): Buffer | null {
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) return null;
  let enc: OpusScript | null = null;
  try {
    enc = new OpusScript(OUT_SAMPLE_RATE, 1, OpusScript.Application.VOIP);
  } catch {
    return null;
  }
  const packets: Buffer[] = [];
  try {
    enc.encoderCTL(OPUS_SET_BITRATE, bitrate);
    const frameBytes = FRAME_SAMPLES * 2;
    for (let off = 0; off < samples * 2; off += frameBytes) {
      let frame = pcm.subarray(off, off + frameBytes);
      if (frame.length < frameBytes) {
        frame = Buffer.concat([frame, Buffer.alloc(frameBytes - frame.length)]);
      }
      packets.push(Buffer.from(enc.encode(frame, FRAME_SAMPLES)));
    }
  } catch {
    return null;
  } finally {
    try {
      enc.delete();
    } catch {
      /* already gone */
    }
  }
  if (packets.length === 0) return null;
  return oggOpusMux(packets, samples * 2);
}

function closeSegment(capture: CaptureSession, speakerId: number) {
  const seg = capture.active.get(speakerId);
  if (!seg) return;
  capture.active.delete(speakerId);
  const pcm = Buffer.concat(seg.chunks);
  if (pcm.length < 2) return;
  const ogg = encodeSegment(pcm, capture.bitrate);
  if (ogg) capture.segments.push({ t: seg.t, speaker: speakerId, ogg });
}

function handleAudio(session: number, serverId: number, opusFrame: Buffer) {
  const interested: CaptureSession[] = [];
  for (const capture of sessions.values()) {
    if (capture.allowed.has(serverId)) interested.push(capture);
  }
  if (interested.length === 0) return;

  const decoder = getDecoder(session);
  let pcm48: Buffer;
  try {
    pcm48 = decoder.decode(Buffer.from(opusFrame));
  } catch {
    // a broken opusscript decoder keeps failing forever, replace it
    try {
      decoder.delete();
    } catch {
      /* swallow */
    }
    decoders.delete(session);
    return;
  }
  const inSamples = pcm48.length / 2;
  if (inSamples === 0) return;

  // 48k -> 24k, keep every 2nd int16 sample
  const outSamples = Math.floor(inSamples / 2);
  const down = Buffer.alloc(outSamples * 2);
  for (let i = 0; i < outSamples; i++) {
    down.writeInt16LE(pcm48.readInt16LE(i * 4), i * 2);
  }

  const now = Date.now();
  for (const capture of interested) {
    const t = now - capture.startedAt;
    let seg = capture.active.get(serverId);
    if (seg) {
      const endT = seg.t + (seg.samples / OUT_SAMPLE_RATE) * 1000;
      if (t - endT > SEGMENT_GAP_MS) {
        closeSegment(capture, serverId);
        seg = undefined;
      }
    }
    if (!seg) {
      seg = { t, samples: 0, chunks: [] };
      capture.active.set(serverId, seg);
    }
    seg.chunks.push(down);
    seg.samples += outSamples;
  }
}

function parseSources(raw: unknown): Set<number> {
  const result = new Set<number>();
  if (!Array.isArray(raw)) return result;
  for (const v of raw) {
    const id = parseInt(String(v), 10);
    if (Number.isFinite(id)) result.add(id);
  }
  return result;
}

function refreshAllowed(capture: CaptureSession) {
  const allowed = computeNearby(capture.target, capture.radius);
  for (const id of capture.extra) allowed.add(id);
  capture.allowed = allowed;
}

/** Ends the session and packs every segment into one BCV2 buffer (header only when nobody talked). */
function finishCapture(capture: CaptureSession): Buffer {
  for (const speakerId of [...capture.active.keys()])
    closeSegment(capture, speakerId);
  const header = Buffer.alloc(8 + capture.segments.length * 10);
  header.write("BCV2", 0, "ascii");
  header.writeUInt32LE(capture.segments.length, 4);
  let offset = 8;
  for (const seg of capture.segments) {
    header.writeUInt32LE(Math.max(0, Math.floor(seg.t)), offset);
    header.writeUInt16LE(seg.speaker, offset + 4);
    header.writeUInt32LE(seg.ogg.length, offset + 6);
    offset += 10;
  }
  return Buffer.concat([header, ...capture.segments.map((s) => s.ogg)]);
}

function takeSession(targetSrcRaw: unknown): CaptureSession | null {
  const targetSrc = parseInt(String(targetSrcRaw), 10);
  const capture = sessions.get(targetSrc);
  if (!capture) return null;
  sessions.delete(targetSrc);
  if (capture.poll) clearInterval(capture.poll);
  if (sessions.size === 0) teardownMumble();
  return capture;
}

exports("StartVoiceCapture", (targetSrcRaw: unknown, radiusRaw: unknown, bitrateRaw?: unknown, extraRaw?: unknown) => {
  if (!callerResource()) return;
  const targetSrc = parseInt(String(targetSrcRaw), 10);
  if (!Number.isFinite(targetSrc) || sessions.has(targetSrc)) return;
  const radius =
    typeof radiusRaw === "number" && radiusRaw > 0 ? radiusRaw : 20.0;
  const bitrate =
    typeof bitrateRaw === "number" && Number.isFinite(bitrateRaw)
      ? Math.min(MAX_VOICE_BITRATE, Math.max(MIN_VOICE_BITRATE, Math.floor(bitrateRaw)))
      : DEFAULT_VOICE_BITRATE;
  const capture: CaptureSession = {
    target: targetSrc,
    radius,
    bitrate,
    startedAt: Date.now(),
    extra: parseSources(extraRaw),
    allowed: new Set<number>(),
    segments: [],
    active: new Map(),
    poll: null,
  };
  refreshAllowed(capture);
  capture.poll = setInterval(() => refreshAllowed(capture), PROXIMITY_POLL_MS);
  sessions.set(targetSrc, capture);
  ensureMumble();
});

exports("SetVoiceCaptureSources", (targetSrcRaw: unknown, extraRaw: unknown) => {
  if (!callerResource()) return;
  const targetSrc = parseInt(String(targetSrcRaw), 10);
  const capture = sessions.get(targetSrc);
  if (!capture) return;
  capture.extra = parseSources(extraRaw);
  refreshAllowed(capture);
});

// Drops the capture, nothing is kept.
exports("StopVoiceCapture", (targetSrcRaw: unknown) => {
  if (!callerResource()) return false;
  return takeSession(targetSrcRaw) !== null;
});

// Stops the capture and streams it to a client as base64 over a latent event
// (bandwidth limited), for merges that happen in the client's NUI (camera
// videos). Silence still arrives as a header-only file.
exports("SendVoiceCaptureToClient", (targetSrcRaw: unknown, viewerSrc: unknown, eventName: unknown, bps?: unknown) => {
  if (!callerResource()) return false;
  if (typeof eventName !== "string" || eventName.length === 0) return false;
  const viewer = parseInt(String(viewerSrc), 10);
  if (!Number.isFinite(viewer)) return false;
  const capture = takeSession(targetSrcRaw);
  if (!capture) return false;
  const data = finishCapture(capture);
  const rate = typeof bps === "number" && bps > 0 ? bps : DEFAULT_LATENT_BPS;
  TriggerLatentClientEvent(eventName, String(viewer), rate, data.toString("base64"));
  return true;
});

// Stops the capture and stores the file where config.storage points, the
// consumer gets a hosted url back. Silence still yields a (header only) file.
exports("StoreVoiceCapture", (targetSrcRaw: unknown, fileNameRaw: unknown, cb: unknown) => {
  const invoker = callerResource();
  if (!invoker || typeof cb !== "function") return;
  const done = cb as (url: string | null, durationMs: number, err: string | null) => void;
  const capture = takeSession(targetSrcRaw);
  if (!capture) {
    done(null, 0, "no capture running for that player");
    return;
  }
  if (!voiceConfig) {
    done(null, 0, "voice config not loaded");
    return;
  }
  const durationMs = Date.now() - capture.startedAt;
  const data = finishCapture(capture);
  const filename = safeFilename(fileNameRaw, `${capture.target}_${Date.now()}`);
  storeVoiceFile(voiceConfig.storage, RESOURCE_NAME, invoker, filename, data)
    .then((result) => {
      if (result.error) log(`^1storing "${filename}" for ${invoker} failed: ${result.error}^0`);
      done(result.url ?? null, durationMs, result.error ?? null);
    })
    .catch((err) => done(null, durationMs, String(err)));
});

// Plays back a "server" recording: the NUI can not fetch the game port over
// http (mixed content), so the bytes travel the game connection instead.
exports("SendStoredVoiceToClient", (viewerSrc: unknown, urlRaw: unknown, eventName: unknown) => {
  const invoker = callerResource();
  if (!invoker || typeof urlRaw !== "string") return false;
  if (typeof eventName !== "string" || eventName.length === 0) return false;
  const viewer = parseInt(String(viewerSrc), 10);
  if (!Number.isFinite(viewer)) return false;
  const data = readStoredVoice(RESOURCE_NAME, invoker, urlRaw);
  if (!data) return false;
  const configured = Number(voiceConfig?.storage?.server?.transferBps);
  const rate = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_LATENT_BPS;
  TriggerLatentClientEvent(eventName, String(viewer), rate, data.toString("base64"));
  return true;
});

exports("DeleteStoredVoice", (urlRaw: unknown) => {
  const invoker = callerResource();
  if (!invoker || typeof urlRaw !== "string") return false;
  return deleteStoredVoice(RESOURCE_NAME, invoker, urlRaw);
});

// Lua and JS runtimes start independently, the config export may not be
// registered yet, retry a few times.
(async () => {
  for (let i = 0; i < 20; i++) {
    try {
      const cfg = global.exports[
        RESOURCE_NAME
      ].GetVoiceConfig() as VoiceConfig | null;
      if (cfg) {
        voiceConfig = cfg;
        break;
      }
    } catch {
      /* not registered yet */
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  if (!voiceConfig)
    log("^1GetVoiceConfig not available, voice capture disabled.^0");
})();
