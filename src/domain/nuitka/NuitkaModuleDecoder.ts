/** Constants blob module decoder. Walks the DataComposer chunk stream,
 * decodes the module table and constant values into bounded facts. The
 * `.bytecode` chunk only publishes existence and size — its
 * content is never exported (no `.pyc`), containers are reported as
 * kind/count only, and a
 * non-open-source protection never publishes any content.
 *
 * Layout provenance (Nuitka 4.3.5 source, confirmed read-only on real
 * 4.3.5 products): `DataComposer._writeConstantsBlob` writes
 * `[name NUL][u32 size][part]` records with no header and no terminator,
 * `.const` files are processed in sorted name order, and every part is
 * `[u16 value count][values][end tag]` (`_writeConstantStream`). The
 * empty name is the legal `__constants` chunk, so it never ends the
 * stream; the caller bounds the blob (the headerless locator at its last
 * record, the legacy resource at its data entry). The module table and
 * the constant value encodings below are SYNTHESIZED: real values follow
 * `constants_blob_spec.h`, so a real value stops the scanner at its first
 * unknown tag and nothing after it is invented.
 *
 * Limits bind where their objects come into existence: the chunk walk stops
 * at `module_count`, a chunk that would exceed `constant_count` is never
 * decoded, one value larger than `constant_value_bytes` stops its chunk, and
 * `constant_nesting_depth` is the container ceiling. A stop is reported as
 * `limit` for the caller to surface as its structured budget failure.
 */

import { crc32 } from "node:zlib";

import { byteToHex } from "../../kernel/byteToHex.js";
import { DEFAULT_NUITKA_READER_LIMITS } from "../artifactReaderLimits.js";
import { BinaryReader } from "../binaryContainer.js";
import { knownCoverage } from "../coverageAccumulator.js";
import { keyedBy, uniqueKeyed } from "../keyedCollection.js";
import {
  NUITKA_BYTECODE_CHUNK_NAME,
  NUITKA_CONSTANTS_CHUNK_NAME_LIMIT,
  NUITKA_CONSTANTS_MIN_PART_SIZE,
  NUITKA_CONSTANTS_VALUE_COUNT_BYTES,
  NUITKA_CONSTANTS_VALUE_TAG_END,
  NUITKA_CONST_TAG_BOOL,
  NUITKA_CONST_TAG_BYTES,
  NUITKA_CONST_TAG_DICT,
  NUITKA_CONST_TAG_FLOAT,
  NUITKA_CONST_TAG_INT,
  NUITKA_CONST_TAG_LIST,
  NUITKA_CONST_TAG_NONE,
  NUITKA_CONST_TAG_TEXT,
  NUITKA_CONST_TAG_TUPLE,
  NUITKA_FILES_CHUNK_NAME,
  NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME,
  NUITKA_GLOBAL_CONSTANTS_LABEL,
  NUITKA_MODULE_TABLE_CHUNK_NAME,
  NUITKA_PROTECTION_DIGEST_BYTES,
  NUITKA_U32_SIZE,
} from "./NuitkaWireFormat.js";

export type NuitkaConstantValueKind =
  | "text"
  | "bytes"
  | "bool"
  | "int"
  | "float"
  | "none"
  | "container"
  | "unknown";

export interface NuitkaConstantFact {
  readonly moduleRef: string;
  readonly index: number;
  readonly valueKind: NuitkaConstantValueKind;
  readonly sourceOffset: number;
  readonly intValue?: string;
  readonly floatValue?: number;
  readonly boolValue?: boolean;
  readonly textValue?: string;
  readonly bytesLength?: number;
  readonly containerKind?: "tuple" | "list" | "dict";
  readonly elementCount?: number;
  readonly unknownTag?: number;
  readonly decoded: "complete" | "partial" | "undecoded";
  /** Exact source bytes behind text/bytes/float values so consumers never
   * re-derive them from a lossy decoded form. */
  readonly textHex?: string;
  readonly textByteLength?: number;
  readonly truncated?: boolean;
  readonly bytesHex?: string;
  readonly floatBitsHex?: string;
}

/** One confirmed chunk in the blob, with its blob-relative span,
 * the inventory aggregation input. Only `constants` chunks are modules:
 * the name-based chunks carry values that belong to no module. */
export interface NuitkaChunkFact {
  readonly name: string;
  readonly kind:
    | "bytecode"
    | "module-table"
    | "constants"
    | "global-constants"
    | "files";
  readonly offset: number;
  readonly size: number;
  readonly declaredValueCount: number | null;
}

export interface NuitkaModuleFact {
  readonly name: string;
  readonly flags: number;
  readonly bytecodeIndex: number;
  readonly bytecodeSize: number;
  /** Opaque native address fact, never resolved to a symbol. */
  readonly functionPointer: bigint | null;
}

export interface NuitkaBytecodeChunkFact {
  readonly exists: boolean;
  readonly size: number;
  readonly codeObjectCount: number | null;
}

export interface NuitkaModuleDecodeResult {
  /** `partial` only when the module table itself stops mid-entry; value
   * decoding outcomes are carried by each constant fact. */
  readonly moduleListing: "decoded" | "partial" | "unknown";
  readonly protection: "open-source" | "commercial-data-hiding" | "unknown";
  readonly crcStatus: "verified" | "mismatch" | "absent" | "unverified";
  /** Digit only when the chunk stream used up the bounded blob exactly;
   * never inferred from consumed bytes. */
  readonly chunkCount: number | null;
  readonly modules: readonly NuitkaModuleFact[];
  readonly constants: readonly NuitkaConstantFact[];
  readonly bytecodeChunk: NuitkaBytecodeChunkFact | null;
  /** Confirmed chunk spans for inventory aggregation; empty when the
   * stream cannot be fully parsed. */
  readonly chunks: readonly NuitkaChunkFact[];
  readonly declaredModuleCount: number | null;
  readonly moduleTableStatus: "recovered" | "partial" | "unknown";
  /** Ordered union of every note below and the blob-level ones. */
  readonly limitations: readonly string[];
  /** Notes about the module table, kept once here instead of in every
   * sub-object that used to repeat the whole list. */
  readonly listingLimitations: readonly string[];
  /** Notes about decoded constant values. */
  readonly decodingLimitations: readonly string[];
  /** The budget the decode stopped at; facts before the stop stay. */
  readonly limit: NuitkaModuleDecodeLimit | null;
}

export type NuitkaModuleLimitParameter =
  | "artifact_limits.nuitka.module_count"
  | "artifact_limits.nuitka.constant_count"
  | "artifact_limits.nuitka.constant_value_bytes";

export interface NuitkaModuleDecodeLimit {
  readonly parameter: NuitkaModuleLimitParameter;
  readonly unit: "count" | "bytes";
  readonly maximum: number;
  /** Smallest count or size seen beyond `maximum`; a lower bound when the
   * decode stopped without examining further records. */
  readonly required: number;
}

/** The caller's resolved `artifact_limits.nuitka` fields. */
export interface NuitkaModuleDecodeLimits {
  readonly module_count: number;
  readonly constant_count: number;
  readonly constant_value_bytes: number;
  readonly constant_nesting_depth: number;
}

export interface NuitkaModuleDecodeOptions {
  readonly declaredCrc32?: number;
  readonly declaredSize?: number;
  /** The documented defaults apply when absent. */
  readonly limits?: NuitkaModuleDecodeLimits;
}

interface ChunkRecord {
  readonly name: string;
  readonly partOffset: number;
  readonly partSize: number;
}

type StreamWalk =
  | { readonly ok: true; readonly chunks: readonly ChunkRecord[] }
  | { readonly ok: false; readonly reason: string }
  | { readonly ok: false; readonly limit: NuitkaModuleDecodeLimit };

const MODULE_TABLE_HEADER_BYTES = 4;
const MODULE_TABLE_ENTRY_FIXED_BYTES = 4 + 4 + 8 + 8;
/** Chunks that are never modules: `.bytecode`, `.files`, the module table
 * and the empty-named global chunk. Every other chunk names a module. */
const NON_MODULE_CHUNK_COUNT = 4;

const unknownResult = (
  limitations: readonly string[],
  protection: NuitkaModuleDecodeResult["protection"],
  crcStatus: NuitkaModuleDecodeResult["crcStatus"],
  limit: NuitkaModuleDecodeLimit | null = null,
): NuitkaModuleDecodeResult => ({
  moduleListing: "unknown",
  protection,
  crcStatus,
  chunkCount: null,
  modules: [],
  constants: [],
  bytecodeChunk: null,
  chunks: [],
  declaredModuleCount: null,
  moduleTableStatus: "unknown",
  limitations,
  listingLimitations: [],
  decodingLimitations: [],
  limit,
});

const crcStatusOf = (
  blob: Buffer,
  declared?: number,
): "verified" | "mismatch" | "absent" => {
  if (declared === undefined) return "absent";
  return crc32(blob) === declared ? "verified" : "mismatch";
};

/** A legal first chunk name can be read at the blob start; its absence
 * together with a CRC mismatch identifies the commercial marker. A leading
 * NUL means no readable name: the commercial data-hiding shape validated
 * against real artifacts starts with the opaque digest, never with a
 * chunk name, so this stays the marker's first test. */
const firstChunkNameReadable = (blob: Buffer): boolean => {
  if (blob.length === 0 || blob[0] === 0) return false;
  const nul = blob.indexOf(0);
  return nul > 0 && nul <= NUITKA_CONSTANTS_CHUNK_NAME_LIMIT;
};

const COMMERCIAL_INNER_HEADER_BYTES = NUITKA_U32_SIZE * 2;

/**
 * Inner-header commercial marker: even when the caller-supplied
 * header CRC is correct, a body that itself opens with a `[u32 crc32]
 * [u32 size]` header whose CRC mismatches and that is followed by at
 * least the digest width of opaque bytes is the commercial data-hiding
 * shape; its content is never published. The exact inner-size match and
 * the CRC mismatch together keep legacy chunk-stream bodies out of this
 * branch.
 */
const commercialInnerMarker = (blob: Buffer): boolean => {
  if (
    blob.length <
    COMMERCIAL_INNER_HEADER_BYTES + NUITKA_PROTECTION_DIGEST_BYTES
  )
    return false;
  const words = new BinaryReader(blob, true, "nuitka");
  if (words.u32(4) !== blob.length - COMMERCIAL_INNER_HEADER_BYTES)
    return false;
  return crc32(blob.subarray(COMMERCIAL_INNER_HEADER_BYTES)) !== words.u32(0);
};

/**
 * Chunk-chain walk over the bounded blob: names bounded and unique, the
 * empty `__constants` name included; sizes at least a value count plus an
 * end tag and inside the blob. Nuitka writes no terminator, so the walk
 * must use up the blob exactly: bytes that are not a record mean the
 * span does not end where the chunk stream ends, and the stream counts
 * as unparseable (`chunk_count=null`) with nothing published. The walk
 * stops at `module_count` modules: one record more than the modules plus
 * the non-module chunks proves the budget is exceeded without
 * materializing the rest of the records.
 */
const walkChunkRecords = (blob: Buffer, moduleCount: number): StreamWalk => {
  const maxChunks = moduleCount + NON_MODULE_CHUNK_COUNT;
  const chunks: ChunkRecord[] = [];
  const seen = new Set<string>();
  const words = new BinaryReader(blob, true, "nuitka");
  let cursor = 0;
  for (;;) {
    if (cursor >= blob.length) return { ok: true, chunks };
    if (chunks.length >= maxChunks)
      return {
        ok: false,
        limit: {
          parameter: "artifact_limits.nuitka.module_count",
          unit: "count",
          maximum: moduleCount,
          required: moduleCount + 1,
        },
      };
    const nul = blob.indexOf(0, cursor);
    if (nul < 0)
      return {
        ok: false,
        reason: `The chunk name at offset ${cursor} has no NUL terminator inside the blob.`,
      };
    const nameLength = nul - cursor;
    if (nameLength > NUITKA_CONSTANTS_CHUNK_NAME_LIMIT)
      return {
        ok: false,
        reason: `The chunk name at offset ${cursor} exceeds the ${NUITKA_CONSTANTS_CHUNK_NAME_LIMIT}-byte name limit.`,
      };
    const name = blob.toString("utf8", cursor, nul);
    if (seen.has(name))
      return {
        ok: false,
        reason: `Duplicate chunk name "${name}" at offset ${cursor}; the stream stays unparseable.`,
      };
    const sizeAt = nul + 1;
    if (blob.length - sizeAt < 4)
      return {
        ok: false,
        reason: `The chunk "${name}" is truncated before its u32 size field.`,
      };
    const partSize = words.u32(sizeAt);
    const partOffset = sizeAt + 4;
    if (partSize < NUITKA_CONSTANTS_MIN_PART_SIZE)
      return {
        ok: false,
        reason: `The chunk "${name}" declares ${partSize} bytes, less than a value count and an end tag; the bytes at offset ${cursor} are not a chunk record.`,
      };
    if (partSize > blob.length - partOffset)
      return {
        ok: false,
        reason: `The chunk "${name}" declares ${partSize} bytes but only ${
          blob.length - partOffset
        } remain inside the blob.`,
      };
    chunks.push({ name, partOffset, partSize });
    seen.add(name);
    cursor = partOffset + partSize;
  }
};

type ValueScan =
  | {
      readonly ok: true;
      readonly next: number;
      readonly truncated: boolean;
      readonly tag: number;
    }
  | {
      readonly ok: false;
      readonly tag: number;
      readonly at: number;
      /** Set when the value's own representation exceeds
       * `constant_value_bytes`: its length, for the limit failure. */
      readonly oversized?: number;
      /** Set only when the tag itself is not a known value tag; a known
       * tag that fails its range is a truncation instead. */
      readonly unknown?: true;
    };

/** What one value scan must stay inside. */
interface ValueBudget {
  /** Largest text/bytes/int representation admitted for one value. */
  readonly maxValueBytes: number;
  /** Container nesting ceiling (`constant_nesting_depth`). */
  readonly maxDepth: number;
}

/** Scans one encoded value to find where the next value starts. Container
 * elements are scanned for positioning only; facts are built by the
 * caller from the top-level tag, and nesting beyond the depth ceiling
 * keeps a truncated fact and stops inside the chunk. */
const scanEncodedValue = (
  part: Buffer,
  cursor: number,
  partEnd: number,
  depth: number,
  budget: ValueBudget,
): ValueScan => {
  if (cursor >= partEnd) return { ok: false, tag: -1, at: cursor };
  const words = new BinaryReader(part, true, "nuitka");
  const tag = words.u8(cursor);
  switch (tag) {
    case NUITKA_CONST_TAG_NONE:
      return { ok: true, next: cursor + 1, truncated: false, tag };
    case NUITKA_CONST_TAG_BOOL:
      if (cursor + 2 > partEnd) return { ok: false, tag, at: cursor };
      return { ok: true, next: cursor + 2, truncated: false, tag };
    case NUITKA_CONST_TAG_INT: {
      if (cursor + 3 > partEnd) return { ok: false, tag, at: cursor };
      const digitsLength = words.u16(cursor + 1);
      if (digitsLength > budget.maxValueBytes)
        return { ok: false, tag, at: cursor, oversized: digitsLength };
      const next = cursor + 3 + digitsLength;
      if (next > partEnd) return { ok: false, tag, at: cursor };
      return { ok: true, next, truncated: false, tag };
    }
    case NUITKA_CONST_TAG_FLOAT:
      if (cursor + 9 > partEnd) return { ok: false, tag, at: cursor };
      return { ok: true, next: cursor + 9, truncated: false, tag };
    case NUITKA_CONST_TAG_TEXT:
    case NUITKA_CONST_TAG_BYTES: {
      if (cursor + 5 > partEnd) return { ok: false, tag, at: cursor };
      const length = words.u32(cursor + 1);
      if (length > budget.maxValueBytes)
        return { ok: false, tag, at: cursor, oversized: length };
      const next = cursor + 5 + length;
      if (next > partEnd) return { ok: false, tag, at: cursor };
      return { ok: true, next, truncated: false, tag };
    }
    case NUITKA_CONST_TAG_TUPLE:
    case NUITKA_CONST_TAG_LIST:
    case NUITKA_CONST_TAG_DICT: {
      if (cursor + 5 > partEnd) return { ok: false, tag, at: cursor };
      const elementCount = words.u32(cursor + 1);
      if (depth >= budget.maxDepth)
        return { ok: true, next: partEnd, truncated: true, tag };
      let position = cursor + 5;
      let truncated = false;
      for (let index = 0; index < elementCount; index += 1) {
        const element = scanEncodedValue(
          part,
          position,
          partEnd,
          depth + 1,
          budget,
        );
        if (!element.ok)
          return {
            ok: false,
            tag: element.tag,
            at: element.at,
            ...(element.oversized === undefined
              ? {}
              : { oversized: element.oversized }),
            ...(element.unknown === undefined
              ? {}
              : { unknown: element.unknown }),
          };
        truncated = truncated || element.truncated;
        position = element.next;
      }
      return { ok: true, next: position, truncated, tag };
    }
    default:
      return { ok: false, tag, at: cursor, unknown: true };
  }
};

/** The constant facts one chunk may add: the `constant_count` budget with
 * what earlier chunks already used, plus the per-value ceilings. */
interface ConstantBudget extends ValueBudget {
  /** `constant_count` itself. */
  readonly maxConstants: number;
  /** Constant facts decoded from earlier chunks. */
  readonly usedConstants: number;
}

const decodeConstantChunk = (
  part: Buffer,
  moduleRef: string,
  budget: ConstantBudget,
): {
  constants: NuitkaConstantFact[];
  partial: boolean;
  declaredValueCount: number | null;
  limitations: string[];
  limit: NuitkaModuleDecodeLimit | null;
} => {
  const limitations: string[] = [];
  const constants: NuitkaConstantFact[] = [];
  const stopped = (
    declaredValueCount: number | null,
    limit: NuitkaModuleDecodeLimit | null = null,
  ) => ({
    constants,
    partial: true,
    declaredValueCount,
    limitations,
    limit,
  });
  if (part.length < NUITKA_CONSTANTS_VALUE_COUNT_BYTES) {
    limitations.push(
      `The constants chunk "${moduleRef}" is truncated before its value count.`,
    );
    return stopped(null);
  }
  const declaredCount = new BinaryReader(part, true, "nuitka").u16(0);
  // constant_count binds before the values are decoded, never after the
  // whole chunk became facts.
  if (budget.usedConstants + declaredCount > budget.maxConstants)
    return stopped(declaredCount, {
      parameter: "artifact_limits.nuitka.constant_count",
      unit: "count",
      maximum: budget.maxConstants,
      required: budget.usedConstants + declaredCount,
    });
  const values = new BinaryReader(part, true, "nuitka");
  let cursor = NUITKA_CONSTANTS_VALUE_COUNT_BYTES;
  let partial = false;
  for (let index = 0; index < declaredCount; index += 1) {
    const scan = scanEncodedValue(part, cursor, part.length, 0, budget);
    if (!scan.ok) {
      if (scan.oversized !== undefined)
        return stopped(declaredCount, {
          parameter: "artifact_limits.nuitka.constant_value_bytes",
          unit: "bytes",
          maximum: budget.maxValueBytes,
          required: scan.oversized,
        });
      if (scan.unknown === true) {
        constants.push({
          moduleRef,
          index,
          valueKind: "unknown",
          sourceOffset: scan.at,
          unknownTag: scan.tag,
          decoded: "undecoded",
        });
        limitations.push(
          `The constants chunk "${moduleRef}" stopped at unknown value tag 0x${byteToHex(scan.tag)} at offset ${scan.at}; later values are not decoded.`,
        );
      } else {
        limitations.push(
          `The constants chunk "${moduleRef}" is truncated at offset ${cursor}; the remaining ${
            declaredCount - index
          } declared values are not decoded.`,
        );
      }
      return stopped(declaredCount);
    }
    const tag = scan.tag;
    const decoded: NuitkaConstantFact["decoded"] = knownCoverage(
      !scan.truncated,
      "constants chunk ends inside the value",
    );
    const base = {
      moduleRef,
      index,
      sourceOffset: cursor,
      decoded,
    };
    let fact: NuitkaConstantFact;
    switch (tag) {
      case NUITKA_CONST_TAG_BOOL:
        fact = {
          ...base,
          valueKind: "bool",
          boolValue: part[cursor + 1] !== 0,
        };
        break;
      case NUITKA_CONST_TAG_INT:
        fact = {
          ...base,
          valueKind: "int",
          intValue: part.toString("ascii", cursor + 3, scan.next),
        };
        break;
      case NUITKA_CONST_TAG_FLOAT:
        fact = {
          ...base,
          valueKind: "float",
          floatValue: values.f64(cursor + 1),
          floatBitsHex: part.subarray(cursor + 1, cursor + 9).toString("hex"),
        };
        break;
      case NUITKA_CONST_TAG_TEXT: {
        const raw = part.subarray(cursor + 5, scan.next);
        fact = {
          ...base,
          valueKind: "text",
          textValue: raw.toString("utf8"),
          textHex: raw.toString("hex"),
          textByteLength: raw.length,
          truncated: false,
        };
        break;
      }
      case NUITKA_CONST_TAG_BYTES: {
        const raw = part.subarray(cursor + 5, scan.next);
        fact = {
          ...base,
          valueKind: "bytes",
          bytesHex: raw.toString("hex"),
          bytesLength: raw.length,
          truncated: false,
        };
        break;
      }
      case NUITKA_CONST_TAG_TUPLE:
      case NUITKA_CONST_TAG_LIST:
      case NUITKA_CONST_TAG_DICT:
        fact = {
          ...base,
          valueKind: "container",
          containerKind:
            tag === NUITKA_CONST_TAG_TUPLE
              ? "tuple"
              : tag === NUITKA_CONST_TAG_LIST
                ? "list"
                : "dict",
          elementCount: values.u32(cursor + 1),
        };
        if (scan.truncated)
          limitations.push(
            `The container constant at offset ${cursor} in chunk "${moduleRef}" exceeds the ${budget.maxDepth}-level nesting ceiling (artifact_limits.nuitka.constant_nesting_depth); only type and element count are kept.`,
          );
        break;
      default:
        fact = { ...base, valueKind: "none" };
        break;
    }
    constants.push(fact);
    cursor = scan.next;
    if (scan.truncated) return stopped(declaredCount);
  }
  // The end tag closes the value list; anything else after the declared
  // values is not interpreted.
  if (
    cursor !== part.length - 1 ||
    part[cursor] !== NUITKA_CONSTANTS_VALUE_TAG_END
  ) {
    limitations.push(
      `${part.length - cursor} bytes remain in the constants chunk "${moduleRef}" after the declared ${declaredCount} values; they are not interpreted.`,
    );
    partial = true;
  }
  return {
    constants,
    partial,
    declaredValueCount: declaredCount,
    limitations,
    limit: null,
  };
};

const decodeModuleTableChunk = (
  part: Buffer,
  maxModules: number,
): {
  modules: NuitkaModuleFact[];
  partial: boolean;
  declaredCount: number | null;
  limitations: string[];
  limit: NuitkaModuleDecodeLimit | null;
} => {
  const limitations: string[] = [];
  const modules: NuitkaModuleFact[] = [];
  if (part.length < MODULE_TABLE_HEADER_BYTES) {
    limitations.push(
      "The module table chunk is truncated before its entry count.",
    );
    return {
      modules,
      partial: true,
      declaredCount: null,
      limitations,
      limit: null,
    };
  }
  const words = new BinaryReader(part, true, "nuitka");
  const entryCount = words.u32(0);
  // module_count binds before the entries become facts.
  if (entryCount > maxModules)
    return {
      modules,
      partial: true,
      declaredCount: entryCount,
      limitations,
      limit: {
        parameter: "artifact_limits.nuitka.module_count",
        unit: "count",
        maximum: maxModules,
        required: entryCount,
      },
    };
  let cursor = MODULE_TABLE_HEADER_BYTES;
  for (let index = 0; index < entryCount; index += 1) {
    const nul = part.indexOf(0, cursor);
    if (
      nul < 0 ||
      nul === cursor ||
      nul > NUITKA_CONSTANTS_CHUNK_NAME_LIMIT + cursor
    ) {
      limitations.push(
        `Module table entry ${index} has no bounded name; remaining entries are not decoded.`,
      );
      return {
        modules,
        partial: true,
        declaredCount: entryCount,
        limitations,
        limit: null,
      };
    }
    const name = part.toString("utf8", cursor, nul);
    const fieldsAt = nul + 1;
    if (part.length - fieldsAt < MODULE_TABLE_ENTRY_FIXED_BYTES) {
      limitations.push(
        `Module table entry "${name}" is truncated before its fixed fields; remaining entries are not decoded.`,
      );
      return {
        modules,
        partial: true,
        declaredCount: entryCount,
        limitations,
        limit: null,
      };
    }
    const bytecodeSize = words.word(fieldsAt + 8, 64);
    if (bytecodeSize > BigInt(Number.MAX_SAFE_INTEGER)) {
      limitations.push(
        `Module table entry "${name}" declares a bytecode size beyond the exact integer range (${bytecodeSize.toString()}); it and the remaining entries are not decoded.`,
      );
      return {
        modules,
        partial: true,
        declaredCount: entryCount,
        limitations,
        limit: null,
      };
    }
    modules.push({
      name,
      flags: words.u32(fieldsAt),
      bytecodeIndex: words.u32(fieldsAt + 4),
      bytecodeSize: Number(bytecodeSize),
      functionPointer: words.word(fieldsAt + 16, 64),
    });
    cursor = fieldsAt + MODULE_TABLE_ENTRY_FIXED_BYTES;
  }
  if (cursor !== part.length) {
    limitations.push(
      `${part.length - cursor} bytes remain in the module table chunk after ${entryCount} entries; they are not interpreted.`,
    );
    return {
      modules,
      partial: true,
      declaredCount: entryCount,
      limitations,
      limit: null,
    };
  }
  return {
    modules,
    partial: false,
    declaredCount: entryCount,
    limitations,
    limit: null,
  };
};

/** Only `constants` chunks are modules; the name-based chunks carry
 * values that belong to no module. */
const chunkKindOf = (name: string): NuitkaChunkFact["kind"] => {
  if (name === NUITKA_BYTECODE_CHUNK_NAME) return "bytecode";
  if (name === NUITKA_MODULE_TABLE_CHUNK_NAME) return "module-table";
  if (name === NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME) return "global-constants";
  if (name === NUITKA_FILES_CHUNK_NAME) return "files";
  return "constants";
};

const valuesWord = (count: number): string =>
  `${count} value${count === 1 ? "" : "s"}`;

export const decodeNuitkaConstantsBlob = async (
  blob: Buffer,
  options?: NuitkaModuleDecodeOptions,
): Promise<NuitkaModuleDecodeResult> => {
  const crcStatus = crcStatusOf(blob, options?.declaredCrc32);
  const declaredSizeMatches =
    options?.declaredSize === undefined || options.declaredSize === blob.length;

  if (crcStatus === "mismatch") {
    if (
      !firstChunkNameReadable(blob) &&
      blob.length >= NUITKA_PROTECTION_DIGEST_BYTES
    )
      return unknownResult(
        [
          "A commercial data-hiding marker was identified: the declared CRC32 mismatches and an opaque digest region follows the header; the content is never published or decrypted.",
        ],
        "commercial-data-hiding",
        crcStatus,
      );
    return unknownResult(
      [
        "The declared blob CRC32 does not match the body; the protection state stays unknown and no content is published.",
      ],
      "unknown",
      crcStatus,
    );
  }

  if (blob.length === 0)
    return unknownResult(
      ["The constants blob is empty; no chunk stream exists."],
      "open-source",
      crcStatus,
    );

  if (commercialInnerMarker(blob))
    return unknownResult(
      [
        "A commercial data-hiding marker was identified behind the header: the inner CRC32 mismatches and an opaque digest region follows; the content is never published or decrypted.",
      ],
      "commercial-data-hiding",
      // `crcStatus` describes the caller-supplied outer CRC, which is intact
      // here; the inner mismatch stays in the note above.
      crcStatus,
    );

  const limits = options?.limits ?? DEFAULT_NUITKA_READER_LIMITS;
  const walk = walkChunkRecords(blob, limits.module_count);
  if (!walk.ok && "limit" in walk)
    return unknownResult(
      [
        "The chunk stream holds more modules than artifact_limits.nuitka.module_count admits; the walk stopped at the allowance and no module or constant facts are published.",
      ],
      "open-source",
      crcStatus,
      walk.limit,
    );
  if (!walk.ok)
    return unknownResult(
      [
        `The chunk stream behind the anchor cannot be fully parsed: ${walk.reason} The chunk count stays unknown and no module or constant facts are published.`,
        ...(declaredSizeMatches
          ? []
          : [
              `The declared constants size ${options?.declaredSize} contradicts the blob length ${blob.length}.`,
            ]),
      ],
      "open-source",
      crcStatus,
    );

  // Blob-level notes plus the two grouped sets; `limitations` is their
  // ordered union, so every note is published from one owner.
  const limitations: string[] = [];
  const listingLimitations: string[] = [];
  const decodingLimitations: string[] = [];
  if (!declaredSizeMatches)
    limitations.push(
      `The declared constants size ${options?.declaredSize} contradicts the blob length ${blob.length}.`,
    );

  let tablePartial = false;
  let modules: NuitkaModuleFact[] = [];
  let constants: NuitkaConstantFact[] = [];
  let bytecodeChunk: NuitkaBytecodeChunkFact | null = null;
  let declaredModuleCount: number | null = null;
  let moduleTableStatus: NuitkaModuleDecodeResult["moduleTableStatus"] =
    "unknown";
  const chunks: NuitkaChunkFact[] = walk.chunks.map((record) => ({
    name: record.name,
    kind: chunkKindOf(record.name),
    offset: record.partOffset,
    size: record.partSize,
    declaredValueCount: null,
  }));
  const partOf = (record: ChunkRecord): Buffer =>
    blob.subarray(record.partOffset, record.partOffset + record.partSize);
  const assembled = (
    limit: NuitkaModuleDecodeLimit | null,
  ): NuitkaModuleDecodeResult => ({
    moduleListing: tablePartial ? "partial" : "decoded",
    protection: "open-source",
    crcStatus,
    chunkCount: walk.chunks.length,
    modules,
    constants,
    bytecodeChunk,
    chunks,
    declaredModuleCount,
    moduleTableStatus,
    limitations,
    listingLimitations,
    decodingLimitations,
    limit,
  });

  // The module table is read first: module_count admits the modules the
  // inventory would list, the table entries plus every constants chunk the
  // table does not cover, and that is decided before any value is decoded.
  // The walk already refused duplicate names, so the unique selection cannot
  // report a repeat.
  const tableRecord = uniqueKeyed(
    keyedBy(walk.chunks, (record) => record.name),
    NUITKA_MODULE_TABLE_CHUNK_NAME,
  );
  const table =
    !tableRecord.ok || tableRecord.value === undefined
      ? null
      : decodeModuleTableChunk(partOf(tableRecord.value), limits.module_count);
  if (table !== null) {
    modules = table.modules;
    declaredModuleCount = table.declaredCount;
    moduleTableStatus = table.partial ? "partial" : "recovered";
    tablePartial = table.partial;
  }
  const tableNames = new Set(modules.map((module) => module.name));
  const listedModules =
    modules.length +
    chunks.filter(
      (chunk) => chunk.kind === "constants" && !tableNames.has(chunk.name),
    ).length;
  if (
    listedModules > limits.module_count ||
    (table !== null && table.limit !== null)
  ) {
    if (table !== null) {
      listingLimitations.push(...table.limitations);
      limitations.push(...table.limitations);
    }
    return assembled(
      table?.limit ?? {
        parameter: "artifact_limits.nuitka.module_count",
        unit: "count",
        maximum: limits.module_count,
        required: listedModules,
      },
    );
  }

  let usedConstants = 0;
  for (const [index, record] of walk.chunks.entries()) {
    const part = partOf(record);
    if (record.name === NUITKA_BYTECODE_CHUNK_NAME) {
      // Existence and size only. The part opens with a u16 count of
      // Nuitka blob-spec values rather than code objects, so the
      // code-object count stays unknown; the content is never published
      // and no `.pyc` is produced.
      bytecodeChunk = {
        exists: true,
        size: record.partSize,
        codeObjectCount: null,
      };
      limitations.push(
        `The ${NUITKA_BYTECODE_CHUNK_NAME} chunk part declares ${valuesWord(new BinaryReader(part, true, "nuitka").u16(0))} (u16 count); code objects are not counted without a Nuitka blob-spec decoder, so the code-object count stays unknown.`,
      );
      continue;
    }
    if (record.name === NUITKA_MODULE_TABLE_CHUNK_NAME) {
      // Notes were decoded above; they join the union at the table's place.
      listingLimitations.push(...table!.limitations);
      limitations.push(...table!.limitations);
      continue;
    }
    const kind = chunks[index]!.kind;
    const values = decodeConstantChunk(part, record.name, {
      maxConstants: limits.constant_count,
      usedConstants,
      maxValueBytes: limits.constant_value_bytes,
      maxDepth: limits.constant_nesting_depth,
    });
    Object.assign(chunks[index]!, {
      declaredValueCount: values.declaredValueCount,
    });
    limitations.push(...values.limitations);
    decodingLimitations.push(...values.limitations);
    // Every decoded chunk spends the constant budget, published or not.
    usedConstants += values.declaredValueCount ?? values.constants.length;
    if (kind === "constants") constants.push(...values.constants);
    else if (
      values.declaredValueCount !== null &&
      values.declaredValueCount > 0
    ) {
      // Name-based chunks belong to no module: their values would dangle
      // in the module aggregation, so only the fact is published.
      const label =
        kind === "global-constants"
          ? NUITKA_GLOBAL_CONSTANTS_LABEL
          : NUITKA_FILES_CHUNK_NAME;
      const note = `The ${label} chunk declares ${valuesWord(values.declaredValueCount)} that belong to no module; they are not published as constant facts.`;
      limitations.push(note);
      decodingLimitations.push(note);
    }
    if (values.limit !== null) return assembled(values.limit);
  }

  return assembled(null);
};
