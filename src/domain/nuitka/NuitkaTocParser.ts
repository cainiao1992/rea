/**
 * Nuitka TOC entry-stream parser.
 *
 * The TOC is a sequence of 12-byte (`flags u32, size u64`) or 16-byte
 * (`flags u32, crc32 u32, size u64`) fixed fields followed by NUL names.
 * Only a *unique* reading is admitted: the parser tries both variants,
 * and a variant survives only when its cursor exactly exhausts the TOC
 * with the LAST flag on the final entry and the body accounting holds
 * (uncompressed: sum of declared sizes equals the accounted member bytes;
 * compressed: one zstd frame decompressing exactly to that total).
 * Compression has no explicit flag: sum match and a leading zstd frame
 * magic are candidates, and both matching at once is a compression
 * ambiguity (`unsupported`), never defaulted to `none`. Symlink entries
 * (flags bit 2) carry a link target instead of body bytes and consume
 * nothing from the body. Reserved flag bits, LAST placement violations
 * and names beyond 4096 characters are format failures; `toc_size`
 * beyond the 256 MiB fixed ceiling is a non-raisable limit.
 */
import { zstdDecompressSync } from "node:zlib";

import { errorMessage } from "../../kernel/errorMessage.js";

import { BinaryReader } from "../binaryContainer.js";
import { decodeNuitkaName } from "./NuitkaNameCodec.js";
import type { NuitkaPayloadHeaderFacts } from "./NuitkaPayloadHeaderParser.js";
import {
  NUITKA_TOC_FLAG_EXECUTABLE,
  NUITKA_TOC_FLAG_LAST,
  NUITKA_TOC_FLAG_SYMLINK,
  NUITKA_TOC_FLAGS_MASK,
  NUITKA_TOC_MAX_SIZE,
  NUITKA_U32_SIZE,
  NUITKA_U64_SIZE,
  NUITKA_ZSTD_FRAME_MAGIC,
} from "./NuitkaWireFormat.js";

/** Fixed allowance: one zstd body frame decompresses to at most 256 MiB
 * of member bytes; larger outputs are rejected. */
export const NUITKA_TOC_MAX_DECOMPRESSED_BYTES = NUITKA_TOC_MAX_SIZE;

export interface NuitkaTocEntryFacts {
  readonly index: number;
  readonly sourceName: string;
  /** Reversible hex of the source name bytes including the NUL. */
  readonly sourceNameHex: string;
  /** Raw TOC u32 flags field (member metadata `flags`). */
  readonly flags: number;
  readonly executable: boolean;
  readonly symlink: boolean;
  readonly linkTarget: string | null;
  readonly linkTargetHex: string | null;
  readonly declaredSize: number | null;
  readonly crc32: number | null;
  readonly contentOffset: number | null;
}

export type NuitkaTocParseResult =
  | {
      readonly status: "parsed";
      readonly entries: readonly NuitkaTocEntryFacts[];
      readonly tocOffset: number;
      readonly tocSize: number;
      readonly bodyOffset: number;
      /** Member bytes the body accounts for: the uncompressed total, and
       * for a compressed body the decompressed frame length (body
       * accounting); the raw `body_size` header field is the stored
       * span starting at `bodyOffset`. */
      readonly bodySize: number;
      readonly entryLayout: "toc-with-crc32" | "toc-without-crc32";
      readonly compression: "none" | "zstd";
      /** Head bytes before the TOC (16 release, 24 with `KAYKAY!`). */
      readonly headerByteLength: number;
    }
  | {
      readonly status: "unsupported";
      readonly reason: string;
      readonly candidates: readonly string[];
    }
  | {
      readonly status: "format";
      readonly reason: string;
      readonly entryIndex: number | null;
      readonly offset: number | null;
    }
  | {
      readonly status: "truncated";
      readonly reason: string;
      readonly offset: number;
    }
  | {
      readonly status: "limit";
      readonly tocSize: number;
      readonly canIncrease: false;
    };

interface TocEntryReading {
  readonly ok: true;
  readonly entries: readonly NuitkaTocEntryFacts[];
  readonly entryLayout: "toc-with-crc32" | "toc-without-crc32";
  /** Sum of declared sizes over non-symlink entries. */
  readonly declaredTotal: number;
}

interface TocEntryFailure {
  readonly ok: false;
  readonly reason: string;
  readonly entryIndex: number | null;
  readonly offset: number | null;
}

const fail = (
  entryIndex: number | null,
  offset: number | null,
  reason: string,
): TocEntryFailure => ({ ok: false, entryIndex, offset, reason });

/** Reads the NUL-terminated name (or link target) starting at `start`,
 * bounded by the TOC end; rejects empty names and over-limit spellings. */
const readNulName = (
  payload: Buffer,
  start: number,
  tocEnd: number,
  entryIndex: number,
  label: string,
):
  | { ok: true; name: string; hex: string; cursorAfter: number }
  | TocEntryFailure => {
  const nul = payload.indexOf(0, start);
  if (nul === -1 || nul >= tocEnd)
    return fail(
      entryIndex,
      start,
      `${label} is not NUL-terminated within the TOC`,
    );
  if (nul === start) return fail(entryIndex, start, `${label} is empty`);
  try {
    const decoded = decodeNuitkaName(payload.subarray(start, nul + 1), "posix");
    return {
      ok: true,
      name: decoded.name,
      hex: decoded.hex,
      cursorAfter: nul + 1,
    };
  } catch (error) {
    return fail(
      entryIndex,
      start,
      `${label} is invalid (${errorMessage(error)})`,
    );
  }
};

const readTocEntries = (
  payload: Buffer,
  tocStart: number,
  tocEnd: number,
  withCrc: boolean,
): TocEntryReading | TocEntryFailure => {
  const reader = new BinaryReader(payload, true, "nuitka TOC");
  const entries: NuitkaTocEntryFacts[] = [];
  let cursor = tocStart;
  let entryIndex = 0;
  let seenLast = false;
  let lastFlaggedIndex = -1;
  let declaredTotal = 0;
  while (cursor < tocEnd) {
    if (seenLast)
      return fail(
        lastFlaggedIndex,
        cursor,
        "entry follows the LAST-flagged entry",
      );
    if (cursor + NUITKA_U32_SIZE + NUITKA_U64_SIZE > tocEnd)
      return fail(entryIndex, cursor, "entry fixed fields are truncated");
    const flags = reader.u32(cursor);
    if ((flags & ~NUITKA_TOC_FLAGS_MASK) !== 0)
      return fail(
        entryIndex,
        cursor,
        `entry flags have reserved bits set (0x${flags.toString(16)})`,
      );
    const symlink = (flags & NUITKA_TOC_FLAG_SYMLINK) !== 0;
    const crcOffset = cursor + NUITKA_U32_SIZE;
    // The CRC field exists only for regular entries in the caching
    // layout; symlink entries skip it (fixture/upstream record shape).
    const sizeOffset = crcOffset + (withCrc && !symlink ? NUITKA_U32_SIZE : 0);
    if (sizeOffset + NUITKA_U64_SIZE > tocEnd)
      return fail(entryIndex, cursor, "entry fixed fields are truncated");
    const size = reader.word(sizeOffset, 64);
    if (size > BigInt(Number.MAX_SAFE_INTEGER))
      return fail(
        entryIndex,
        sizeOffset,
        "entry size exceeds the supported range",
      );
    let cursorAfter = sizeOffset + NUITKA_U64_SIZE;
    const name = readNulName(
      payload,
      cursorAfter,
      tocEnd,
      entryIndex,
      "entry name",
    );
    if (!name.ok) return name;
    cursorAfter = name.cursorAfter;
    let crc32: number | null = null;
    if (symlink) {
      const target = readNulName(
        payload,
        cursorAfter,
        tocEnd,
        entryIndex,
        "link target",
      );
      if (!target.ok) return target;
      cursorAfter = target.cursorAfter;
      entries.push({
        index: entryIndex,
        sourceName: name.name,
        sourceNameHex: name.hex,
        flags,
        executable: (flags & NUITKA_TOC_FLAG_EXECUTABLE) !== 0,
        symlink: true,
        linkTarget: target.name,
        linkTargetHex: target.hex,
        declaredSize: null,
        crc32: null,
        contentOffset: null,
      });
    } else {
      if (withCrc) crc32 = reader.u32(crcOffset);
      const declaredSize = Number(size);
      entries.push({
        index: entryIndex,
        sourceName: name.name,
        sourceNameHex: name.hex,
        flags,
        executable: (flags & NUITKA_TOC_FLAG_EXECUTABLE) !== 0,
        symlink: false,
        linkTarget: null,
        linkTargetHex: null,
        declaredSize,
        crc32,
        contentOffset: tocEnd + declaredTotal,
      });
      declaredTotal += declaredSize;
    }
    if (flags & NUITKA_TOC_FLAG_LAST) {
      seenLast = true;
      lastFlaggedIndex = entryIndex;
    }
    cursor = cursorAfter;
    entryIndex += 1;
  }
  if (!seenLast)
    return fail(
      entries.length,
      cursor,
      "TOC ends without the LAST flag on the final entry",
    );
  return {
    ok: true,
    entries,
    entryLayout: withCrc ? "toc-with-crc32" : "toc-without-crc32",
    declaredTotal,
  };
};

export const parseNuitkaToc = (
  payload: Buffer,
  header: NuitkaPayloadHeaderFacts,
): NuitkaTocParseResult => {
  if (header.tocSize > NUITKA_TOC_MAX_SIZE)
    return { status: "limit", tocSize: header.tocSize, canIncrease: false };
  const tocOffset = header.headerByteLength;
  const tocEnd = tocOffset + header.tocSize;
  if (header.tocSize === 0)
    return {
      status: "format",
      reason: "an empty TOC is not a Nuitka payload",
      entryIndex: null,
      offset: tocOffset,
    };
  if (tocEnd > payload.length)
    return {
      status: "truncated",
      reason: `declared TOC range extends to ${tocEnd}, past the payload end (${payload.length})`,
      offset: tocOffset,
    };
  const bodyOffset = tocEnd;
  const storedBodySpan = payload.length - bodyOffset;
  const storedBodyValid = storedBodySpan >= header.bodySize;
  const storedBody = storedBodyValid
    ? payload.subarray(bodyOffset, bodyOffset + header.bodySize)
    : null;

  const accepted: {
    reading: TocEntryReading;
    compression: "none" | "zstd";
  }[] = [];
  const failures: TocEntryFailure[] = [];

  for (const withCrc of [false, true]) {
    const reading = readTocEntries(payload, tocOffset, tocEnd, withCrc);
    if (!reading.ok) {
      failures.push(reading);
      continue;
    }
    const noneHolds =
      reading.declaredTotal === header.bodySize && storedBodyValid;
    // Compression candidates are structural: a
    // declared-total match nominates `none` and a leading zstd frame
    // magic nominates `zstd`, independent of decompression accounting.
    const zstdCandidate =
      storedBody !== null &&
      storedBody
        .subarray(0, NUITKA_ZSTD_FRAME_MAGIC.length)
        .equals(NUITKA_ZSTD_FRAME_MAGIC);
    if (noneHolds && zstdCandidate)
      return {
        status: "unsupported",
        reason:
          "the body is compression-ambiguous: it both matches the declared member total and starts with a zstd frame magic",
        candidates: ["none", "zstd"],
      };
    let zstdHolds = false;
    if (zstdCandidate) {
      try {
        // The ceiling binds the inflate itself: a body beyond it is not a
        // candidate and never materializes first.
        const decompressed = zstdDecompressSync(storedBody!, {
          maxOutputLength: NUITKA_TOC_MAX_DECOMPRESSED_BYTES,
        });
        zstdHolds = decompressed.length === reading.declaredTotal;
      } catch {
        zstdHolds = false;
      }
    }
    if (noneHolds) accepted.push({ reading, compression: "none" });
    if (zstdHolds) accepted.push({ reading, compression: "zstd" });
  }

  if (accepted.length === 1) {
    const { reading, compression } = accepted[0]!;
    return {
      status: "parsed",
      entries: reading.entries,
      tocOffset,
      tocSize: header.tocSize,
      bodyOffset,
      bodySize: reading.declaredTotal,
      entryLayout: reading.entryLayout,
      compression,
      headerByteLength: header.headerByteLength,
    };
  }
  if (accepted.length > 1)
    return {
      status: "unsupported",
      reason:
        "both TOC entry variants can exhaust the TOC with body accounting; no unique entry layout exists",
      candidates: accepted.map((item) => item.reading.entryLayout),
    };
  const deepest = failures.reduce<TocEntryFailure | undefined>(
    (deepest, failure) =>
      deepest === undefined || (failure.offset ?? 0) > (deepest.offset ?? 0)
        ? failure
        : deepest,
    undefined,
  );
  if (deepest === undefined)
    return {
      status: "format",
      reason: `neither entry layout accounts for the declared body size ${header.bodySize}`,
      entryIndex: null,
      offset: bodyOffset,
    };
  return {
    status: "format",
    reason: deepest.reason,
    entryIndex: deepest.entryIndex,
    offset: deepest.offset,
  };
};
