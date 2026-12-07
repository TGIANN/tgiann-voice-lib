// Minimal Mumble TCP/TLS client — connects to the FXServer embedded Mumble
// server, authenticates, listens to the tunneled audio (UDPTunnel over TCP,
// no real UDP/OCB2 crypto needed) and emits raw Opus frames per speaking
// player.
//
// Protocol reference: https://github.com/mumble-voip/mumble/blob/master/docs/dev/network-protocol
// FXServer connects real players to Mumble with the username "[<serverId>] <name>"
// (citizenfx voip-server-mumble messagehandler.cpp), the serverId is parsed
// back out of UserState.name.

import net from "node:net";
import tls from "node:tls";
import { EventEmitter } from "node:events";
import {
  encodeVarintField,
  encodeBoolField,
  encodeStringField,
  decodeMessage,
  getUint,
  getString,
} from "./protobuf";

export const MSG = {
  Version: 0,
  UDPTunnel: 1,
  Authenticate: 2,
  Ping: 3,
  Reject: 4,
  ServerSync: 5,
  ChannelState: 7,
  UserRemove: 8,
  UserState: 9,
  CryptSetup: 15,
  CodecVersion: 21,
  ServerConfig: 24,
  PermissionQuery: 20,
} as const;

const PING_INTERVAL_MS = 10000;
const SERVER_ID_PREFIX_RE = /^\[(\d+)\]/;

// Audio packet header: top 3 bits type, bottom 5 bits target. type 4 = Opus.
const AUDIO_TYPE_OPUS = 4;
const OPUS_LENGTH_MASK = 0x1fff;

// Raw audio packets use Mumble's own "PacketDataStream" varint scheme, which
// is COMPLETELY different from protobuf LEB128 (PacketDataStream.h
// decode_next_int). Only used for audio packets, control messages stay protobuf.
function readPdsVarint(buf: Buffer, offset: number, recursionLevel = 0): { value: number; next: number } {
  let pos = offset;
  const next = () => {
    if (pos >= buf.length) throw new Error("pds varint: buffer ended");
    return buf[pos++];
  };
  const v = next();
  let value: number;
  if ((v & 0x80) === 0x00) {
    value = v & 0x7f;
  } else if ((v & 0xc0) === 0x80) {
    value = ((v & 0x3f) << 8) | next();
  } else if ((v & 0xf0) === 0xf0) {
    const tag = v & 0xfc;
    if (tag === 0xf0) {
      value = next() * 0x1000000 + next() * 0x10000 + next() * 0x100 + next();
    } else if (tag === 0xf4) {
      value = 0;
      for (let i = 0; i < 8; i++) value = value * 256 + next();
    } else if (tag === 0xf8) {
      if (recursionLevel >= 8) throw new Error("pds varint: recursion limit");
      const inner = readPdsVarint(buf, pos, recursionLevel + 1);
      value = -inner.value;
      pos = inner.next;
    } else if (tag === 0xfc) {
      value = -(v & 0x03);
    } else {
      throw new Error("pds varint: unknown pattern");
    }
  } else if ((v & 0xf0) === 0xe0) {
    value = ((v & 0x0f) << 24) + (next() << 16) + (next() << 8) + next();
  } else if ((v & 0xe0) === 0xc0) {
    value = ((v & 0x1f) << 16) + (next() << 8) + next();
  } else {
    throw new Error("pds varint: unknown pattern");
  }
  return { value, next: pos };
}

export interface MumbleAudioEvent {
  session: number;
  serverId: number;
  sequence: number;
  opusFrame: Buffer;
}

interface MumbleClientOptions {
  host: string;
  port: number;
  username: string;
}

export class MumbleClient extends EventEmitter {
  private readonly host: string;
  private readonly port: number;
  private readonly username: string;
  private socket: tls.TLSSocket | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  connected = false;
  // Mumble UserState.session -> FiveM serverId
  private readonly sessionToServerId = new Map<number, number>();
  // Own session (from ServerSync) and every channel seen so far — pma-voice
  // features (radio/phone) run in separate channels, we register as a
  // "listening channel" (UserState field 21) on all of them to receive that
  // audio too.
  private mySession: number | null = null;
  private readonly knownChannels = new Set<number>();

  constructor({ host, port, username }: MumbleClientOptions) {
    super();
    this.host = host;
    this.port = port;
    this.username = username;
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const rawSocket = net.connect({ host: this.host, port: this.port });
      const onRawError = (err: Error) => reject(err);
      rawSocket.once("error", onRawError);
      rawSocket.once("connect", () => {
        rawSocket.removeListener("error", onRawError);
        // FXServer's embedded Mumble generates a fresh self-signed cert per
        // install, there is no CA to pin against — verification is disabled
        // on purpose. Keep mumbleHost on 127.0.0.1 (loopback), pointing it at
        // a remote host would expose this connection to MITM.
        const socket = tls.connect({ socket: rawSocket, rejectUnauthorized: false });
        socket.once("error", (err: Error) => {
          this.teardown();
          reject(err);
        });
        socket.once("secureConnect", () => {
          this.socket = socket;
          this.attachDataHandler();
          this.sendVersion();
          this.sendAuthenticate();
          this.pingTimer = setInterval(() => this.sendPing(), PING_INTERVAL_MS);
          this.connected = true;
          resolve();
        });
        socket.on("close", () => {
          this.connected = false;
          this.teardown();
          this.emit("close");
        });
      });
    });
  }

  private teardown() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.sessionToServerId.clear();
    this.mySession = null;
    this.knownChannels.clear();
  }

  disconnect() {
    if (this.socket) {
      try {
        this.socket.destroy();
      } catch {
        /* swallow */
      }
    }
    this.teardown();
    this.connected = false;
  }

  private writeFrame(type: number, payload: Buffer) {
    if (!this.socket) return;
    const header = Buffer.alloc(6);
    header.writeUInt16BE(type, 0);
    header.writeUInt32BE(payload.length, 2);
    this.socket.write(Buffer.concat([header, payload]));
  }

  private sendVersion() {
    const payload = Buffer.concat([
      encodeStringField(2, "tgiann-voice-lib capture"),
      encodeStringField(3, "tgiann-voice-lib"),
      encodeStringField(4, "1.0.0"),
    ]);
    this.writeFrame(MSG.Version, payload);
  }

  private sendAuthenticate() {
    const payload = Buffer.concat([
      encodeStringField(1, this.username),
      encodeBoolField(5, true), // opus = true
    ]);
    this.writeFrame(MSG.Authenticate, payload);
  }

  private sendPing() {
    this.writeFrame(MSG.Ping, encodeVarintField(1, Date.now()));
  }

  // Register as a listener on the given channels so speakers outside our own
  // channel still reach us through UDPTunnel.
  private subscribeToChannels(channelIds: number[]) {
    if (channelIds.length === 0 || typeof this.mySession !== "number") return;
    const parts = [encodeVarintField(1, this.mySession)];
    for (const id of channelIds) parts.push(encodeVarintField(21, id));
    this.writeFrame(MSG.UserState, Buffer.concat(parts));
  }

  private attachDataHandler() {
    this.socket?.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.drainBuffer();
    });
  }

  private drainBuffer() {
    while (this.buffer.length >= 6) {
      const type = this.buffer.readUInt16BE(0);
      const len = this.buffer.readUInt32BE(2);
      if (this.buffer.length < 6 + len) break; // partial packet, wait for more
      const payload = this.buffer.subarray(6, 6 + len);
      this.buffer = this.buffer.subarray(6 + len);
      this.handleMessage(type, payload);
    }
  }

  private handleMessage(type: number, payload: Buffer) {
    switch (type) {
      case MSG.UDPTunnel:
        // raw legacy audio packet, not protobuf
        this.handleAudioPacket(payload);
        break;
      case MSG.UserState: {
        const fields = decodeMessage(payload);
        const session = getUint(fields, 1);
        const name = getString(fields, 3);
        if (typeof session === "number" && typeof name === "string") {
          const m = SERVER_ID_PREFIX_RE.exec(name);
          if (m) {
            this.sessionToServerId.set(session, Number(m[1]));
          } else {
            this.sessionToServerId.delete(session);
          }
        }
        break;
      }
      case MSG.UserRemove: {
        const fields = decodeMessage(payload);
        const session = getUint(fields, 1);
        if (typeof session === "number") this.sessionToServerId.delete(session);
        break;
      }
      case MSG.Reject: {
        const fields = decodeMessage(payload);
        this.emit("reject", getString(fields, 2) || "unknown reason");
        break;
      }
      case MSG.ServerSync: {
        const fields = decodeMessage(payload);
        const session = getUint(fields, 1);
        if (typeof session === "number") {
          this.mySession = session;
          this.subscribeToChannels([...this.knownChannels]);
        }
        break;
      }
      case MSG.ChannelState: {
        const fields = decodeMessage(payload);
        const channelId = getUint(fields, 1);
        if (typeof channelId === "number" && !this.knownChannels.has(channelId)) {
          this.knownChannels.add(channelId);
          this.subscribeToChannels([channelId]);
        }
        break;
      }
      default:
        break;
    }
  }

  // Legacy audio packet parsing (voice_data.md), only Opus (type 4) matters.
  private handleAudioPacket(buf: Buffer) {
    if (buf.length < 1) return;
    const header = buf[0];
    const audioType = (header >> 5) & 0x07;
    if (audioType !== AUDIO_TYPE_OPUS) return;

    let pos = 1;
    let session: number, sequence: number, opusHeader: number;
    try {
      const s = readPdsVarint(buf, pos);
      session = s.value;
      pos = s.next;
      const sq = readPdsVarint(buf, pos);
      sequence = sq.value;
      pos = sq.next;
      const oh = readPdsVarint(buf, pos);
      opusHeader = oh.value;
      pos = oh.next;
    } catch {
      return; // broken/partial packet
    }

    const frameLen = opusHeader & OPUS_LENGTH_MASK;
    if (pos + frameLen > buf.length) return;
    const opusFrame = buf.subarray(pos, pos + frameLen);
    if (frameLen === 0) return; // end of speech marker

    const serverId = this.sessionToServerId.get(session);
    if (typeof serverId !== "number") return; // unmapped session (bot/external)

    this.emit("audio", { session, serverId, sequence, opusFrame } satisfies MumbleAudioEvent);
  }
}
