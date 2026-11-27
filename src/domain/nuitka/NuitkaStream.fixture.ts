/** Synthetic Nuitka KAX/KAY stream fixture factories (domain layer, pure
 * bytes).
 *
 * Fixtures for the KAX/KAY stream layout, with wire facts from real Nuitka
 * 4.3.5 products. These bytes prove reader boundary and fail-closed behavior
 * only; they do not prove that a real Nuitka bootstrap accepts them.
 *
 * Payload region layout produced here (all integers little-endian):
 * - magic `KAX` (plaintext) or `KAY` (zstd);
 * - POSIX stream entry: name (narrow bytes) NUL + u8 flags (bit0 exec,
 *   bit1 symlink) + u64 size + [u32 crc32] + content; symlink entries
 *   write flags + link target name only (no size/crc/content);
 * - Windows stream entry: name (UTF-16LE) NUL + u64 size + [u32 crc32]
 *   + content (no flags byte);
 * - stream terminates at an empty name (immediate NUL);
 * - KAY global: one zstd frame over the whole member stream;
 * - KAY per-file: no outer frame, each entry u32 archive_size followed
 *   by an independent zstd frame that decompresses exactly to size;
 * - crc32 is only written by caching builds; the producer writes
 *   `crc32 or 1`, so 0 means "checksum unavailable", never expected 0.
 */
import { crc32 as nodeCrc32, zstdCompressSync } from "node:zlib";

import { NUITKA_CONSTANTS_VALUE_TAG_END } from "./NuitkaWireFormat.js";

export const NUITKA_KAX_MAGIC = Buffer.from("KAX", "latin1");
export const NUITKA_KAY_MAGIC = Buffer.from("KAY", "latin1");
export const NUITKA_ZSTD_FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
/** First 8 bytes of the real Linux `.rodata` carrier. */
export const NUITKA_ELF_SECTION_PREFIX = Buffer.from([
  0x01, 0x00, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

export const fixtureCrc32 = (bytes: Buffer): number => nodeCrc32(bytes) >>> 0;

const fixtureU8 = (value: number): Buffer => Buffer.from([value]);

const fixtureU16 = (value: number): Buffer => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
};

const fixtureU32 = (value: number): Buffer => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value >>> 0);
  return bytes;
};

const fixtureU64 = (value: number | bigint): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};

export type NuitkaFixtureDialect = "posix" | "windows";

export interface NuitkaFixtureMember {
  readonly name: string;
  /** Overrides the exact name bytes (invalid UTF-8 samples and alike). */
  readonly rawName?: Buffer;
  /** POSIX only: bit0 executable, bit1 symlink. */
  readonly flags?: number;
  /** POSIX symlink entries: target name, no size/crc/content follow. */
  readonly linkTarget?: string;
  readonly content?: Buffer;
  /** Presence writes the CRC field; `"zero"` writes the unusable value 0. */
  readonly crc32?: number | "zero";
}

const memberNameBytes = (
  member: NuitkaFixtureMember,
  dialect: NuitkaFixtureDialect,
): Buffer => {
  if (member.rawName !== undefined) return member.rawName;
  const name =
    dialect === "windows"
      ? Buffer.from(member.name, "utf16le")
      : Buffer.from(member.name, "utf8");
  return Buffer.concat([
    name,
    dialect === "windows" ? Buffer.from([0, 0]) : Buffer.from([0]),
  ]);
};

const memberCrcBytes = (member: NuitkaFixtureMember): Buffer =>
  member.crc32 === undefined
    ? Buffer.alloc(0)
    : fixtureU32(member.crc32 === "zero" ? 0 : member.crc32);

export const posixStreamRecord = (member: NuitkaFixtureMember): Buffer => {
  const parts: Buffer[] = [memberNameBytes(member, "posix")];
  const flags = member.flags ?? 0;
  parts.push(fixtureU8(flags));
  if ((flags & 0b10) !== 0) {
    if (member.linkTarget === undefined)
      throw new Error("posix symlink fixture member needs linkTarget");
    parts.push(
      Buffer.concat([Buffer.from(member.linkTarget, "utf8"), Buffer.from([0])]),
    );
    return Buffer.concat(parts);
  }
  const content = member.content ?? Buffer.alloc(0);
  parts.push(fixtureU64(content.length), memberCrcBytes(member), content);
  return Buffer.concat(parts);
};

export const windowsStreamRecord = (member: NuitkaFixtureMember): Buffer => {
  const content = member.content ?? Buffer.alloc(0);
  return Buffer.concat([
    memberNameBytes(member, "windows"),
    fixtureU64(content.length),
    memberCrcBytes(member),
    content,
  ]);
};

export const streamTerminator = (dialect: NuitkaFixtureDialect): Buffer =>
  dialect === "windows" ? Buffer.from([0, 0]) : Buffer.from([0]);

export interface NuitkaStreamFixtureOptions {
  readonly dialect: NuitkaFixtureDialect;
  readonly members: readonly NuitkaFixtureMember[];
  /** Caching builds write per-member CRC fields; default builds do not. */
  readonly checksums?: boolean;
  /** Zero bytes after the terminator inside the closed stream. */
  readonly innerZeroPadding?: number;
  /** Non-zero carrier constants after the terminator (open carriers). */
  readonly tailAfterTerminate?: Buffer;
}

const streamRecords = (options: NuitkaStreamFixtureOptions): Buffer => {
  const record =
    options.dialect === "windows" ? windowsStreamRecord : posixStreamRecord;
  return Buffer.concat(options.members.map(record));
};

const withChecksums = (
  options: NuitkaStreamFixtureOptions,
): NuitkaStreamFixtureOptions => {
  if (options.checksums !== true) return options;
  return {
    ...options,
    members: options.members.map((member) => ({
      ...member,
      crc32: member.crc32 ?? fixtureCrc32(member.content ?? Buffer.alloc(0)),
    })),
  };
};

/** `KAX` payload: member records stored plaintext. */
export const kaxPayload = (options: NuitkaStreamFixtureOptions): Buffer => {
  const withCrc = withChecksums(options);
  return Buffer.concat([
    NUITKA_KAX_MAGIC,
    streamRecords(withCrc),
    streamTerminator(withCrc.dialect),
    Buffer.alloc(withCrc.innerZeroPadding ?? 0),
    withCrc.tailAfterTerminate ?? Buffer.alloc(0),
  ]);
};

/** `KAY` global payload: magic + a single zstd frame over the member stream. */
export const kayGlobalPayload = (
  options: NuitkaStreamFixtureOptions,
): Buffer => {
  const withCrc = withChecksums(options);
  const stream = Buffer.concat([
    streamRecords(withCrc),
    streamTerminator(withCrc.dialect),
    Buffer.alloc(withCrc.innerZeroPadding ?? 0),
  ]);
  return Buffer.concat([
    NUITKA_KAY_MAGIC,
    zstdCompressSync(stream),
    withCrc.tailAfterTerminate ?? Buffer.alloc(0),
  ]);
};

/** `KAY` per-file payload: magic + per-entry independent zstd frames. */
export const kayPerFilePayload = (
  options: NuitkaStreamFixtureOptions,
): Buffer => {
  const withCrc = withChecksums(options);
  const parts: Buffer[] = [NUITKA_KAY_MAGIC];
  for (const member of withCrc.members) {
    if ((member.flags ?? 0) & 0b10)
      throw new Error("per-file fixture does not model symlink entries");
    const content = member.content ?? Buffer.alloc(0);
    const frame = zstdCompressSync(content);
    parts.push(
      memberNameBytes(member, withCrc.dialect),
      // POSIX records keep the u8 flags byte; Windows
      // records carry none.
      ...(withCrc.dialect === "posix" ? [fixtureU8(member.flags ?? 0)] : []),
      fixtureU64(content.length),
      memberCrcBytes(member),
      fixtureU32(frame.length),
      frame,
    );
  }
  parts.push(streamTerminator(withCrc.dialect));
  return Buffer.concat(parts);
};

/**
 * A no-CRC POSIX stream whose with-CRC interpretation still parses to the
 * terminator with a wrong member set: the misread
 * consumes the first member's content prefix as CRC and re-aligns onto a
 * short second member before terminating.
 */
export const misalignedNoCrcPayload = (): Buffer => {
  const firstContent = Buffer.concat([
    fixtureU32(0x01020304), // misread as the first member's CRC
    fixtureU64(4), // misread as the second member's size
  ]);
  return Buffer.concat([
    NUITKA_KAX_MAGIC,
    Buffer.concat([
      Buffer.from("a\0", "latin1"),
      fixtureU8(1),
      fixtureU64(firstContent.length),
      firstContent,
    ]),
    Buffer.concat([
      Buffer.from("b\0", "latin1"),
      fixtureU8(0),
      fixtureU64(4),
      Buffer.from("DATA", "latin1"),
    ]),
    Buffer.from([0]),
  ]);
};

/** Magic followed by bytes no field stream can self-consistently parse. */
export const bareMagicPayload = (magic: Buffer = NUITKA_KAX_MAGIC): Buffer =>
  Buffer.concat([magic, Buffer.from([0xff, 0xff, 0xff, 0x7f])]);

/** Two magic sites: the first is bare, the second fully self-consistent. */
export const multiCandidatePayload = (
  options: NuitkaStreamFixtureOptions,
): Buffer =>
  Buffer.concat([
    NUITKA_KAY_MAGIC,
    Buffer.from([0x00, 0x11, 0x22, 0x33]),
    kaxPayload(options),
  ]);

/** Appends the self-evident u64 payload length trailer (some carriers). */
export const withPayloadLengthTrailer = (payload: Buffer): Buffer =>
  Buffer.concat([payload, fixtureU64(payload.length)]);

/**
 * Legacy `RT_RCDATA/27` closed-carrier body for ≤4.0.8 onefile builds
 * (real 4.0.8 sample facts): the stored trailer value equals
 * the resource size minus 8, so it can be stripped without reading the
 * whole carrier. Built from verified sample facts; not a byte-for-byte
 * replica of any one product.
 */
export const legacyResource27Body = (payload: Buffer): Buffer =>
  withPayloadLengthTrailer(payload);

/** Region bytes: carrier constants before and after an embedded payload. */
export const carrierRegionBytes = (
  payload: Buffer,
  context: { readonly before?: Buffer; readonly after?: Buffer } = {},
): Buffer =>
  Buffer.concat([
    context.before ?? Buffer.alloc(0),
    payload,
    context.after ?? Buffer.alloc(0),
  ]);

/** Linux-style `.rodata` region: 8-byte prefix + optional alignment pad. */
export const elfRoDataRegionBytes = (
  payload: Buffer,
  architecture: "arm64" | "x64" = "arm64",
): Buffer =>
  carrierRegionBytes(payload, {
    before: Buffer.concat([
      NUITKA_ELF_SECTION_PREFIX,
      Buffer.alloc(architecture === "x64" ? 8 : 0),
    ]),
  });

// ---- TOC layout (upstream develop 4.4rc12 facts: the release payload head is
// two u64s, entries are 12 bytes without CRC / 16 bytes with CRC, flags bits
// 1/2/4, body follows the TOC). ----

/** Debug builds prefix the head with this 8-byte marker (incl. NUL). */
export const NUITKA_TOC_DEBUG_PREFIX = Buffer.from("KAYKAY!\0", "latin1");
/** Fixed format ceiling: never raisable via caller limits. */
export const NUITKA_TOC_MAX_BYTES = 256 * 1024 * 1024;
export const NUITKA_TOC_FLAG_EXECUTABLE = 0b001;
export const NUITKA_TOC_FLAG_SYMLINK = 0b010;
export const NUITKA_TOC_FLAG_LAST = 0b100;

export type NuitkaTocEntryLayout = "with-crc32" | "without-crc32";

export interface NuitkaTocFixtureEntry {
  readonly name: string;
  readonly executable?: boolean;
  /** Symlink entry: link target follows the name; no size/crc/content. */
  readonly linkTarget?: string;
  readonly content?: Buffer;
  /** with-crc32 layout only; `"zero"` writes the unusable value 0. */
  readonly crc32?: number | "zero";
}

export type NuitkaTocLastFlagMode = "correct" | "missing" | "early" | "extra";

export interface NuitkaTocPayloadOptions {
  readonly entries: readonly NuitkaTocFixtureEntry[];
  /** 16-byte (caching) vs 12-byte (default) entry variant. */
  readonly entryLayout?: NuitkaTocEntryLayout;
  /** POSIX narrow bytes (default) or Windows UTF-16LE names. */
  readonly nameEncoding?: "utf8" | "utf16le";
  /** Debug builds write the `KAYKAY!` prefix; release does not. */
  readonly debugPrefix?: boolean;
  /** `none` concatenates contents; `zstd` writes one frame over them. */
  readonly compression?: "none" | "zstd";
  readonly lastFlag?: NuitkaTocLastFlagMode;
  /** Adds reserved bit 0x08 to this entry's flags (format error). */
  readonly reservedFlagEntryIndex?: number;
  /** Overrides the raw `toc_size` header field (ceiling/short cases). */
  readonly tocSizeOverride?: number;
  /** Overrides the raw `body_size` header field (surplus/short body). */
  readonly bodySizeOverride?: number;
}

const tocNameBytes = (value: string, encoding: "utf8" | "utf16le"): Buffer =>
  encoding === "utf16le"
    ? Buffer.concat([Buffer.from(value, "utf16le"), Buffer.from([0, 0])])
    : Buffer.concat([Buffer.from(value, "utf8"), Buffer.from([0])]);

const tocEntryCrcBytes = (
  entry: NuitkaTocFixtureEntry,
  layout: NuitkaTocEntryLayout,
): Buffer =>
  layout === "with-crc32" && !entry.linkTarget
    ? fixtureU32(
        entry.crc32 === undefined
          ? // Real caching builds write an actual CRC for every regular
            // member (24/24 matched); only `"zero"` forces the
            // unusable 0 value.
            fixtureCrc32(entry.content ?? Buffer.alloc(0))
          : entry.crc32 === "zero"
            ? 0
            : entry.crc32,
      )
    : Buffer.alloc(0);

/**
 * One TOC entry record: `flags u32` + [`crc32 u32`] + `size u64` + NUL
 * name (+ NUL link target for symlink entries, no size/crc/content).
 * Fixed fields precede the name; byte order is little-endian.
 */
export const tocEntryRecord = (
  entry: NuitkaTocFixtureEntry,
  layout: NuitkaTocEntryLayout = "without-crc32",
  encoding: "utf8" | "utf16le" = "utf8",
  extraFlags = 0,
): Buffer => {
  const flags =
    (entry.executable === true ? NUITKA_TOC_FLAG_EXECUTABLE : 0) |
    (entry.linkTarget !== undefined ? NUITKA_TOC_FLAG_SYMLINK : 0) |
    extraFlags;
  const content = entry.content ?? Buffer.alloc(0);
  return Buffer.concat([
    fixtureU32(flags),
    tocEntryCrcBytes(entry, layout),
    fixtureU64(content.length),
    tocNameBytes(entry.name, encoding),
    ...(entry.linkTarget !== undefined
      ? [tocNameBytes(entry.linkTarget, encoding)]
      : []),
  ]);
};

const tocLastFlagExtra = (
  index: number,
  lastIndex: number,
  mode: NuitkaTocLastFlagMode,
): number => {
  const isLast = index === lastIndex;
  switch (mode) {
    case "correct":
      return isLast ? NUITKA_TOC_FLAG_LAST : 0;
    case "missing":
      return 0;
    case "early":
      return index === 1 && !isLast ? NUITKA_TOC_FLAG_LAST : 0;
    case "extra":
      return isLast || index === lastIndex - 1 ? NUITKA_TOC_FLAG_LAST : 0;
  }
};

/**
 * TOC payload: `[KAYKAY!?] u64 toc_size u64 body_size` + entry records +
 * body. The body is the concatenated member contents (uncompressed) or a
 * single zstd frame over them; the header fields default to the real
 * byte counts so accounting holds, and the overrides deliberately break
 * it (surplus/short body, ceiling breach, TOC not exactly exhausted).
 */
export const tocPayload = (options: NuitkaTocPayloadOptions): Buffer => {
  const layout = options.entryLayout ?? "without-crc32";
  const encoding = options.nameEncoding ?? "utf8";
  const lastFlag = options.lastFlag ?? "correct";
  const lastIndex = options.entries.length - 1;
  const toc = Buffer.concat(
    options.entries.map((entry, index) =>
      tocEntryRecord(
        entry,
        layout,
        encoding,
        tocLastFlagExtra(index, lastIndex, lastFlag) |
          (index === options.reservedFlagEntryIndex ? 0x08 : 0),
      ),
    ),
  );
  const contents = options.entries
    .filter((entry) => entry.linkTarget === undefined)
    .map((entry) => entry.content ?? Buffer.alloc(0));
  const body =
    options.compression === "zstd"
      ? zstdCompressSync(Buffer.concat(contents))
      : Buffer.concat(contents);
  const header = Buffer.concat([
    options.debugPrefix === true ? NUITKA_TOC_DEBUG_PREFIX : Buffer.alloc(0),
    fixtureU64(options.tocSizeOverride ?? toc.length),
    fixtureU64(options.bodySizeOverride ?? body.length),
  ]);
  return Buffer.concat([header, toc, body]);
};

/** Two u64s with an empty TOC: never admitted as Nuitka. */
export const emptyTocPayload = (): Buffer =>
  Buffer.concat([fixtureU64(0), fixtureU64(0)]);

// ---- Constants blob. Chunk records come from Nuitka 4.3.5 source
// `DataComposer._writeConstantsBlob`: `[UTF-8 name NUL][u32 size][part]`
// with no header and no terminator, written in sorted `.const` filename
// order (`.bytecode`, the empty-named `__constants`, `.files`, then one
// chunk per module). Every part is `[u16 value count][values][value end
// tag]` (`_writeConstantStream`). The record and part framing below follow
// that source and were confirmed on real 4.3.5 product bytes; the module
// table and the constant VALUE encodings below are SYNTHESIZED and do not
// match `constants_blob_spec.h`. Protection fixtures model the marker
// only: no decryptable content is ever constructed. ----

/** Headerless incbin anchor in the payload section (4.1.3+ layout). */
export const NUITKA_CONSTANTS_ANCHOR = Buffer.from(".bytecode\0", "latin1");
export const NUITKA_BYTECODE_CHUNK_NAME = ".bytecode";
/** Synthesized module-table chunk name; never observed in real bytes. */
export const NUITKA_MODULE_TABLE_CHUNK_NAME = "module_table";
export const NUITKA_CONSTANTS_NAME_LIMIT = 4096;

export interface NuitkaFixtureChunk {
  readonly name: string;
  readonly part: Buffer;
  /** Overrides the declared u32 size (out-of-bounds / mismatch cases). */
  readonly sizeOverride?: number;
}

/** One DataComposer chunk record: `name NUL` + `u32 size` + part bytes.
 * The empty name is legal: Nuitka stores `__constants.const` under it. */
export const constantsChunkRecord = (chunk: NuitkaFixtureChunk): Buffer => {
  const name = Buffer.from(chunk.name, "utf8");
  if (name.length > NUITKA_CONSTANTS_NAME_LIMIT)
    throw new Error("constants fixture chunk name must be bounded");
  return Buffer.concat([
    name,
    Buffer.from([0]),
    fixtureU32(chunk.sizeOverride ?? chunk.part.length),
    chunk.part,
  ]);
};

/**
 * Chunk stream: consecutive records and nothing else. Nuitka writes no
 * terminator, so a blob ends where its last record ends; bytes after it
 * belong to the carrier, never to the stream.
 */
export const constantsStream = (
  chunks: readonly NuitkaFixtureChunk[],
): Buffer => Buffer.concat(chunks.map(constantsChunkRecord));

/** `[u16 value count][values][end tag]` framing shared by every chunk part. */
const chunkPart = (count: number, values: Buffer): Buffer =>
  Buffer.concat([
    fixtureU16(count),
    values,
    Buffer.from([NUITKA_CONSTANTS_VALUE_TAG_END]),
  ]);

/**
 * `.bytecode` chunk part: the u16 value count followed by opaque value
 * bytes and the end tag. Readers report existence and size only; the
 * count is not a code-object count and the content is never published.
 */
export const bytecodeChunkPart = (
  valueCount: number,
  contentBytes: Buffer = Buffer.alloc(64, 0x4b),
): Buffer => chunkPart(valueCount, contentBytes);

/** Module table entry fields; layout is synthesized. */
export interface NuitkaFixtureModuleTableEntry {
  readonly name: string;
  readonly flags: number;
  readonly bytecodeIndex: number;
  readonly bytecodeSize: number | bigint;
  /** Opaque native address fact, never resolved to a symbol (I.4). */
  readonly functionPointer: bigint;
}

export const moduleTableChunkPart = (
  entries: readonly NuitkaFixtureModuleTableEntry[],
): Buffer =>
  Buffer.concat([
    fixtureU32(entries.length),
    ...entries.flatMap((entry) => [
      Buffer.concat([Buffer.from(entry.name, "utf8"), Buffer.from([0])]),
      fixtureU32(entry.flags),
      fixtureU32(entry.bytecodeIndex),
      fixtureU64(entry.bytecodeSize),
      fixtureU64(entry.functionPointer),
    ]),
  ]);

// Synthesized constant value tags; never verified against
// real DataComposer output on product bytes.
export const NUITKA_CONST_TAG_NONE = 0x00;
export const NUITKA_CONST_TAG_BOOL = 0x01;
export const NUITKA_CONST_TAG_INT = 0x02;
export const NUITKA_CONST_TAG_FLOAT = 0x03;
export const NUITKA_CONST_TAG_TEXT = 0x04;
export const NUITKA_CONST_TAG_BYTES = 0x05;
export const NUITKA_CONST_TAG_TUPLE = 0x06;
export const NUITKA_CONST_TAG_LIST = 0x07;
export const NUITKA_CONST_TAG_DICT = 0x08;

export type NuitkaFixtureConstant =
  | { readonly kind: "none" }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "int"; readonly decimal: string }
  | { readonly kind: "float"; readonly value: number }
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "bytes"; readonly value: Buffer }
  | {
      readonly kind: "container";
      readonly container: "tuple" | "list" | "dict";
      readonly elementCount: number;
      /** Nested encodings; readers must not expand past limits. */
      readonly elements?: readonly NuitkaFixtureConstant[];
    }
  | { readonly kind: "unknown"; readonly tag: number };

const constantEncoding = (constant: NuitkaFixtureConstant): Buffer => {
  switch (constant.kind) {
    case "none":
      return Buffer.from([NUITKA_CONST_TAG_NONE]);
    case "bool":
      return Buffer.from([NUITKA_CONST_TAG_BOOL, constant.value ? 1 : 0]);
    case "int": {
      const digits = Buffer.from(constant.decimal, "ascii");
      const length = Buffer.alloc(2);
      length.writeUInt16LE(digits.length);
      return Buffer.concat([
        Buffer.from([NUITKA_CONST_TAG_INT]),
        length,
        digits,
      ]);
    }
    case "float": {
      const bytes = Buffer.alloc(9);
      bytes[0] = NUITKA_CONST_TAG_FLOAT;
      bytes.writeDoubleLE(constant.value, 1);
      return bytes;
    }
    case "text": {
      const value = Buffer.from(constant.value, "utf8");
      return Buffer.concat([
        Buffer.from([NUITKA_CONST_TAG_TEXT]),
        fixtureU32(value.length),
        value,
      ]);
    }
    case "bytes":
      return Buffer.concat([
        Buffer.from([NUITKA_CONST_TAG_BYTES]),
        fixtureU32(constant.value.length),
        constant.value,
      ]);
    case "container":
      return Buffer.concat([
        Buffer.from([
          constant.container === "tuple"
            ? NUITKA_CONST_TAG_TUPLE
            : constant.container === "list"
              ? NUITKA_CONST_TAG_LIST
              : NUITKA_CONST_TAG_DICT,
        ]),
        fixtureU32(constant.elementCount),
        ...(constant.elements ?? []).map(constantEncoding),
      ]);
    case "unknown":
      return Buffer.from([constant.tag]);
  }
};

/** Module constants chunk part: the real `[u16 count][values][end tag]`
 * framing around the synthesized value encodings. */
export const constantValuesChunkPart = (
  constants: readonly NuitkaFixtureConstant[],
): Buffer =>
  chunkPart(constants.length, Buffer.concat(constants.map(constantEncoding)));

/** 4.0.8 module resource-3 body replica: 1,014 bytes. The first 17 bytes
 * are an empty `.bytecode` chunk record; the next byte opens an
 * empty-named record whose size field declares more bytes than the body
 * holds, so the stream cannot be fully parsed. Built from verified sample
 * facts; not a byte-for-byte replica of any one product. */
export const legacyConstantsBlobBody = (): Buffer =>
  Buffer.concat([
    constantsChunkRecord({
      name: NUITKA_BYTECODE_CHUNK_NAME,
      part: bytecodeChunkPart(0, Buffer.alloc(0)),
    }),
    Buffer.from([0x00]),
    Buffer.alloc(996, 0x2f),
  ]);

export interface NuitkaConstantsBlobHeaderOptions {
  readonly crcMode?: "correct" | "mismatch";
  /** Overrides the raw u32 size field (header length mismatch cases). */
  readonly sizeOverride?: number;
}

/** Legacy `[u32 crc32][u32 size]` header over a constants blob body
 * (≤4.0.8 Windows builds only; never the current layout). */
export const constantsBlobWithHeader = (
  body: Buffer,
  options: NuitkaConstantsBlobHeaderOptions = {},
): Buffer => {
  const correctCrc = fixtureCrc32(body);
  const crc =
    options.crcMode === "mismatch"
      ? (correctCrc ^ 0xffffffff) >>> 0
      : correctCrc;
  return Buffer.concat([
    fixtureU32(crc),
    fixtureU32(options.sizeOverride ?? body.length),
    body,
  ]);
};

/** Synthetic commercial protection header: CRC deliberately mismatched
 * and a 16-byte digest marker between header and opaque payload; only
 * the marker is modeled, payload bytes carry no real secret (0.5). */
export const NUITKA_PROTECTION_DIGEST_BYTES = 16;

export const commercialProtectedConstantsBlob = (
  payload: Buffer = Buffer.alloc(32, 0x5a),
): Buffer => {
  const afterHeader = Buffer.concat([
    Buffer.alloc(NUITKA_PROTECTION_DIGEST_BYTES, 0xd1),
    payload,
  ]);
  return Buffer.concat([
    fixtureU32((fixtureCrc32(afterHeader) ^ 0xffffffff) >>> 0),
    fixtureU32(afterHeader.length),
    afterHeader,
  ]);
};

export interface NuitkaHeaderlessIncbinOptions {
  readonly leadingCarrier?: Buffer;
  readonly trailingCarrier?: Buffer;
}

/** Headerless incbin region: carrier constants, then the chunk stream
 * whose start doubles as the `.bytecode\0` anchor (4.1.3+ layout), then
 * whatever the carrier places after the blob. */
export const headerlessIncbinRegion = (
  chunks: readonly NuitkaFixtureChunk[],
  options: NuitkaHeaderlessIncbinOptions = {},
): Buffer =>
  Buffer.concat([
    options.leadingCarrier ?? Buffer.alloc(32, 0xab),
    constantsStream(chunks),
    options.trailingCarrier ?? Buffer.alloc(0),
  ]);

/** 4.3.5 module observation: the `.bytecode\0` anchor followed by an
 * empty `.bytecode` chunk record (count 0, end tag) and one further byte
 * of carrier data. Module-mode products open their blob with exactly this
 * empty chunk. */
export const emptyBytecodeChunkRegion = (): Buffer =>
  Buffer.concat([
    constantsChunkRecord({
      name: NUITKA_BYTECODE_CHUNK_NAME,
      part: bytecodeChunkPart(0, Buffer.alloc(0)),
    }),
    Buffer.from([0x00]),
  ]);
