// Minimal protobuf wire-format encode/decode — only the wire types used by
// Mumble control messages (Version, Authenticate, Ping, UserState, ServerSync,
// Reject): 0 (varint), 1 (fixed64), 2 (length-delimited), 5 (fixed32).

export type ProtoFields = Map<number, (bigint | Buffer)[]>;

export function writeVarint(value: number | bigint): Buffer {
  let v = BigInt(value);
  const bytes: number[] = [];
  for (;;) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) {
      bytes.push(b | 0x80);
    } else {
      bytes.push(b);
      break;
    }
  }
  return Buffer.from(bytes);
}

export function readVarint(buf: Buffer, offset: number): { value: bigint; next: number } {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  for (;;) {
    if (pos >= buf.length) throw new Error("varint: buffer ended");
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7n;
  }
  return { value: result, next: pos };
}

function tagByte(fieldNum: number, wireType: number): Buffer {
  return writeVarint((fieldNum << 3) | wireType);
}

export function encodeVarintField(fieldNum: number, value: number | bigint): Buffer {
  return Buffer.concat([tagByte(fieldNum, 0), writeVarint(value)]);
}

export function encodeBoolField(fieldNum: number, bool: boolean): Buffer {
  return encodeVarintField(fieldNum, bool ? 1 : 0);
}

export function encodeBytesField(fieldNum: number, bytes: Buffer | Uint8Array): Buffer {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  return Buffer.concat([tagByte(fieldNum, 2), writeVarint(buf.length), buf]);
}

export function encodeStringField(fieldNum: number, str: string): Buffer {
  return encodeBytesField(fieldNum, Buffer.from(String(str), "utf8"));
}

// Groups a protobuf message by field number. Repeated fields keep every value,
// values stay raw (varint: bigint, length-delimited/fixed: Buffer).
export function decodeMessage(buf: Buffer): ProtoFields {
  const fields: ProtoFields = new Map();
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.next;
    const fieldNum = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 0x7n);
    let value: bigint | Buffer;
    if (wireType === 0) {
      const v = readVarint(buf, pos);
      value = v.value;
      pos = v.next;
    } else if (wireType === 1) {
      value = buf.subarray(pos, pos + 8);
      pos += 8;
    } else if (wireType === 2) {
      const len = readVarint(buf, pos);
      pos = len.next;
      const n = Number(len.value);
      value = buf.subarray(pos, pos + n);
      pos += n;
    } else if (wireType === 5) {
      value = buf.subarray(pos, pos + 4);
      pos += 4;
    } else {
      throw new Error(`protobuf: unsupported wire type ${wireType}`);
    }
    let arr = fields.get(fieldNum);
    if (!arr) {
      arr = [];
      fields.set(fieldNum, arr);
    }
    arr.push(value);
  }
  return fields;
}

export function getUint(fields: ProtoFields, fieldNum: number): number | undefined {
  const arr = fields.get(fieldNum);
  if (!arr || arr.length === 0) return undefined;
  return Number(arr[0]);
}

export function getString(fields: ProtoFields, fieldNum: number): string | undefined {
  const arr = fields.get(fieldNum);
  if (!arr || arr.length === 0) return undefined;
  const v = arr[0];
  return Buffer.isBuffer(v) ? v.toString("utf8") : undefined;
}
