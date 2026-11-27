/**
 * Fixed wire-format constants for Nuitka KAX/KAY onefile payloads and the
 * TOC layout, owned by the domain layer.
 * Values are facts observed in Nuitka 4.3.5 products and the
 * upstream OnefileBootstrap.c source; the revision table records which
 * layout applies to which upstream version range.
 */

export const NUITKA_KAX_MAGIC = Buffer.from("KAX", "latin1");
export const NUITKA_KAY_MAGIC = Buffer.from("KAY", "latin1");
/** Zstd frame magic `28 b5 2f fd` distinguishing KAY global vs per-file. */
export const NUITKA_ZSTD_FRAME_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

export type NuitkaNameDialect = "posix" | "windows";

/** Fixed format limit: member names are at most 4096 characters. */
export const NUITKA_NAME_LIMIT = 4096;

export const NUITKA_U32_SIZE = 4;
export const NUITKA_U64_SIZE = 8;

export const NUITKA_FLAG_EXECUTABLE = 0b01;
export const NUITKA_FLAG_SYMLINK = 0b10;
/** POSIX stream flags accept only bits 0/1; other bits are format errors. */
export const NUITKA_POSIX_FLAGS_MASK =
  NUITKA_FLAG_EXECUTABLE | NUITKA_FLAG_SYMLINK;

/**
 * CRC semantics: the field exists only in caching builds and
 * the producer writes `crc32 or 1`, so an observed 0 never means an
 * expected CRC of 0 — it means the checksum value is unusable.
 */
export const NUITKA_CRC_UNUSABLE_VALUE = 0;

/**
 * TOC layout (upstream develop source): 16-byte header, 12/16-byte entry
 * variants, `toc_size` capped at 256 MiB, LAST flag on the final entry.
 */
export const NUITKA_TOC_HEADER_SIZE = NUITKA_U64_SIZE * 2;
export const NUITKA_TOC_MAX_SIZE = 256 * 1024 * 1024;
export const NUITKA_TOC_FLAG_EXECUTABLE = 0b001;
export const NUITKA_TOC_FLAG_SYMLINK = 0b010;
export const NUITKA_TOC_FLAG_LAST = 0b100;
export const NUITKA_TOC_FLAGS_MASK =
  NUITKA_TOC_FLAG_EXECUTABLE | NUITKA_TOC_FLAG_SYMLINK | NUITKA_TOC_FLAG_LAST;

// ---- Constants blob: the legacy
// `RT_RCDATA/3` `[u32 crc32][u32 size]` header exists only in ≤4.0.8
// Windows builds; 4.1.3+ carries a headerless incbin chunk stream whose
// first record name doubles as the `.bytecode\0` anchor. ----
export const NUITKA_CONSTANTS_RESOURCE_TYPE_RCDATA = 10;
export const NUITKA_CONSTANTS_RESOURCE_ID = 3;
/** `[u32 crc32][u32 size]` legacy header (never the current layout). */
export const NUITKA_CONSTANTS_HEADER_SIZE = NUITKA_U32_SIZE * 2;
export const NUITKA_CONSTANTS_ANCHOR = Buffer.from(".bytecode\0", "latin1");
export const NUITKA_CONSTANTS_CHUNK_NAME_LIMIT = 4096;
/** Synthetic/observed commercial data-hiding digest marker width (0.5). */
export const NUITKA_PROTECTION_DIGEST_BYTES = 16;

/**
 * Every chunk part is `[u16 value count][values][end tag]`
 * (`DataComposer._writeConstantStream`): no u32 count exists in a part, the
 * count is a number of values rather than of code objects, and the smallest
 * legal part is an empty chunk (count plus end tag). The end tag value is
 * the default `constants_blob_spec.h` TAG_END.
 */
export const NUITKA_CONSTANTS_VALUE_COUNT_BYTES = 2;
export const NUITKA_CONSTANTS_VALUE_TAG_END = 0x2e;
export const NUITKA_CONSTANTS_MIN_PART_SIZE =
  NUITKA_CONSTANTS_VALUE_COUNT_BYTES + 1;

// Chunk records are `[UTF-8 name NUL][u32 size][part]` with no terminator.
// Nuitka writes `.const` files in sorted filename order and derives chunk
// names from them (`DataComposerInterface.deriveModuleConstantsBlobName`):
// `__bytecode` sorts first, `__constants` is stored under an empty name,
// and every module chunk carries its module name. The value tags below
// are SYNTHESIZED: no `module_table` chunk exists in real products, and
// real values follow `constants_blob_spec.h` (ASCII tags, varints,
// zero-terminated strings), so a real value stops the scanner at its
// first unknown tag.
export const NUITKA_BYTECODE_CHUNK_NAME = ".bytecode";
export const NUITKA_FILES_CHUNK_NAME = ".files";
export const NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME = "";
/** Display reference for constants of the empty-named `__constants` chunk. */
export const NUITKA_GLOBAL_CONSTANTS_LABEL = "__constants";
export const NUITKA_MODULE_TABLE_CHUNK_NAME = "module_table";
export const NUITKA_CONST_TAG_NONE = 0x00;
export const NUITKA_CONST_TAG_BOOL = 0x01;
export const NUITKA_CONST_TAG_INT = 0x02;
export const NUITKA_CONST_TAG_FLOAT = 0x03;
export const NUITKA_CONST_TAG_TEXT = 0x04;
export const NUITKA_CONST_TAG_BYTES = 0x05;
export const NUITKA_CONST_TAG_TUPLE = 0x06;
export const NUITKA_CONST_TAG_LIST = 0x07;
export const NUITKA_CONST_TAG_DICT = 0x08;

/**
 * Version boundary table, from source and product evidence through
 * 2026-11-23. It annotates features with the upstream version ranges where
 * they were verified; field sets are decided by structural facts (carrier
 * dialect, caching parameter, resource directory contents, magic), never by
 * the version number. Out-of-scope shapes are recorded as explicit
 * `unsupported` entries instead of being silently excluded.
 */
export type NuitkaVersionFeature =
  | "kax-kay-stream"
  | "per-member-crc"
  | "pe-rcdata-resources"
  | "constants-blob-crc-header"
  | "toc-layout"
  | "unknown";

export interface NuitkaVersionBoundary {
  readonly id: string;
  readonly feature: NuitkaVersionFeature;
  readonly nuitkaVersions: string;
  readonly support: "supported" | "unsupported";
  readonly evidence: string;
  readonly notes: string;
}

export const NUITKA_VERSION_BOUNDARIES: readonly NuitkaVersionBoundary[] = [
  {
    id: "kax-kay-stream-1",
    feature: "kax-kay-stream",
    nuitkaVersions: "1.9.7 – 4.3.5",
    support: "supported",
    evidence:
      "upstream source 1.9.7/2.4.11/2.7.5/4.0.8/4.3.5; real 4.3.5 products on macOS/Linux/Windows",
    notes:
      "field sets follow the carrier dialect and {CACHE_DIR}, never the version number; POSIX narrow-byte names + u8 flags, Windows UTF-16LE without flags; KAY global or per-file zstd; archive per-file (u32 archive_size + independent frames) stable since 1.9.7",
  },
  {
    id: "per-member-crc-caching",
    feature: "per-member-crc",
    nuitkaVersions: "1.9.7 – 4.3.5 (caching builds only)",
    support: "supported",
    evidence:
      "source writes `crc32 or 1` since 1.9.7; real caching products 4.0.8 4/4 and 4.3.5 6/6 CRC matches",
    notes:
      "CRC field presence follows the caching build parameter, never the version number; a stored 0 means the checksum value is unusable, not an expected 0",
  },
  {
    id: "pe-rcdata-27-3",
    feature: "pe-rcdata-resources",
    nuitkaVersions: "≤ 4.0.8 Windows builds",
    support: "supported",
    evidence:
      "source MAKEINTRESOURCE(27)/(3) through 4.0.8, gone from 4.1.3; real 4.0.8 x64/x86 products; 4.3.5 has no type 10",
    notes:
      "ID 27 carries the onefile payload (closed carrier, u64 payload-length trailer), ID 3 the module constants blob; admission reads the actual resource directory, never the version number; 4.1+ locates blobs via incbin/named sections",
  },
  {
    id: "constants-crc-header-27-3",
    feature: "constants-blob-crc-header",
    nuitkaVersions: "≤ 4.0.8 Windows builds",
    support: "supported",
    evidence:
      "HelpersConstantsBlob.c carries CRC verification through 4.0.8 and none from 4.1.3; real 4.0.8 products carry the [u32 crc32][u32 size] header on resource 3",
    notes:
      'the outer [u32 crc32][u32 size] header is never the current layout; 4.1+ must report crc_status="absent"',
  },
  {
    id: "toc-develop-4.4rc12",
    feature: "toc-layout",
    nuitkaVersions: "develop 4.4rc12 (commit e241721a) only",
    support: "supported",
    evidence: "no stable release 1.9.7–4.3.5 emits a TOC",
    notes:
      "only this commit's 12/16-byte entry variants are recognized; the KAYKAY! debug head and trailing length stay outside support",
  },
  {
    id: "toc-stable-release",
    feature: "toc-layout",
    nuitkaVersions:
      "stable releases with a TOC (none published as of 2026-11-23)",
    support: "unsupported",
    evidence: "unverified: no stable release with a TOC exists yet",
    notes:
      "explicitly unsupported until a stable release ships a TOC; extend this table then instead of reusing the develop rules",
  },
  {
    id: "unknown-revision",
    feature: "unknown",
    nuitkaVersions: "any version outside the recorded boundaries",
    support: "unsupported",
    evidence: "no verified evidence for other revisions",
    notes:
      "unknown revisions are explicitly unsupported; field sets are never guessed from the version number",
  },
];
