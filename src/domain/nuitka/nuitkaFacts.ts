import { z } from "zod";

/**
 * Nuitka format metadata schemas, owned by the Nuitka adapter. Fields are
 * filled only from confirmed carrier/payload bytes; `null` and `unknown`
 * keep unconfirmed facts explicit.
 */

const offset = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const uint32 = z.number().int().min(0).max(0xffff_ffff);
const hexBytes = z.string().regex(/^(?:[0-9a-f]{2})*$/u);

/** Root metadata facts for one confirmed Nuitka layout on its carrier. */
export const nuitkaMetadataSchema = z.strictObject({
  kind: z.literal("nuitka"),
  layout_family: z.enum(["kax-kay-stream", "toc"]).nullable(),
  layout_revision: z.string().nullable(),
  carrier: z
    .enum([
      "appended-tail",
      "pe-certificate-overlay",
      "elf-section",
      "macho-section",
      "pe-resource",
      "pe-section",
    ])
    .nullable(),
  carrier_resource_type: z.number().int().min(0).max(0xffff).nullable(),
  carrier_resource_id: z.union([z.string(), z.number()]).nullable(),
  carrier_section: z.string().nullable(),
  compile_mode: z.enum([
    "onefile",
    "standalone",
    "module",
    "accelerated",
    "unknown",
  ]),
  nuitka_version: z.string().nullable(),
  python_version: z.string().nullable(),
  entry_module: z.string().nullable(),
  payload_offset: offset.nullable(),
  payload_size: offset.nullable(),
  payload_end: offset.nullable(),
  payload_compression: z.enum(["none", "zstd", "unknown"]),
  payload_archive_mode: z.enum([
    "none",
    "single-stream",
    "per-file-zstd",
    "unknown",
  ]),
  payload_checksum_layout: z.enum(["with-crc32", "without-crc32", "unknown"]),
  payload_encrypted: z.boolean(),
  toc_offset: offset.nullable(),
  toc_size: offset.nullable(),
  body_offset: offset.nullable(),
  body_size: offset.nullable(),
  zero_padding_bytes: offset,
  trailing_carrier_bytes: offset.nullable(),
  entry_layout: z
    .enum([
      "stream-with-crc32",
      "stream-without-crc32",
      "toc-with-crc32",
      "toc-without-crc32",
    ])
    .nullable(),
  certificate_table_offset: offset.nullable(),
  machine: uint32.nullable(),
  evidence_source: z.enum([
    "carrier-layout",
    "named-section",
    "pe-resource",
    "pe-section",
    "module-metadata",
  ]),
});
export type NuitkaMetadata = z.infer<typeof nuitkaMetadataSchema>;

/** Declared member facts; `null` keeps "not declared by this layout" explicit. */
export const nuitkaEntryMetadataSchema = z.strictObject({
  kind: z.literal("nuitka-entry"),
  entry_index: uint32,
  source_name: z.string(),
  source_name_hex: hexBytes,
  encoding: z.enum(["utf-8", "windows-utf16le", "unknown"]),
  flags: uint32.nullable(),
  executable: z.boolean().nullable(),
  symlink: z.boolean().nullable(),
  link_target: z.string().nullable(),
  link_target_hex: hexBytes.nullable(),
  checksum_declared: z.boolean(),
  crc32: uint32.nullable(),
  compressed_size: offset.nullable(),
  content_origin: z.enum([
    "toc-body",
    "kax-stream",
    "kay-stream",
    "kay-per-file",
  ]),
  relative_offset: offset.nullable(),
});
export type NuitkaEntryMetadata = z.infer<typeof nuitkaEntryMetadataSchema>;

/** One confirmed embedded-format claim on a byte range. */
export const nuitkaFormatClaimSchema = z.strictObject({
  format: z.string(),
  layout: z.string().nullable(),
  offset: offset.nullable(),
  length: offset.nullable(),
  evidence: z.array(z.string()),
});
export type NuitkaFormatClaim = z.infer<typeof nuitkaFormatClaimSchema>;

/**
 * Typed facts for a range claimed by multiple confirmed formats whose nesting
 * cannot be proven from member boundaries; candidates are sorted by format ID.
 */
export const nuitkaFormatConflictFactsSchema = z.strictObject({
  field: z.string(),
  nesting: z.enum(["outer-owned", "inner-member", "undetermined"]),
  candidates: z.array(nuitkaFormatClaimSchema),
});
export type NuitkaFormatConflictFacts = z.infer<
  typeof nuitkaFormatConflictFactsSchema
>;

// ---- Constants blob module/constant facts.
// These schemas type the decoder output for the inventory
// aggregation; fields are filled only from confirmed chunk-stream
// bytes, `null` keeps "not verifiable" explicit, and protected content is
// never represented. ----

export const nuitkaBytecodeChunkSchema = z.strictObject({
  present: z.boolean(),
  size: offset.nullable(),
  code_object_count: offset.nullable(),
});

/** One module table row: name/flags/bytecode index/size plus the native
 * function pointer as an opaque address fact (never resolved). */
export const nuitkaConstantsBlobFactsSchema = z.strictObject({
  carrier: z.enum(["pe-rt-rcdata-3", "headerless-incbin", "section"]),
  offset,
  size: offset.nullable(),
  crc32: uint32.nullable(),
  crc_status: z.enum(["verified", "mismatch", "absent", "unverified"]),
  protection: z.enum(["open-source", "commercial-data-hiding", "unknown"]),
  declared_count: offset.nullable(),
  chunk_count: offset.nullable(),
  chunk_name: z.string().nullable(),
  bytecode_chunk: nuitkaBytecodeChunkSchema.nullable(),
  module_table_status: z.enum(["recovered", "partial", "unknown"]),
  limitations: z.array(z.string()),
});
export type NuitkaConstantsBlobFacts = z.infer<
  typeof nuitkaConstantsBlobFactsSchema
>;

/** Losslessly representable constant values only: ints as
 * decimal strings, containers as kind/count, unknown tags never decoded. */
export const nuitkaConstantValueSchema = z.discriminatedUnion("value_kind", [
  z.strictObject({
    value_kind: z.literal("text"),
    text: z.string().nullable(),
    text_hex: hexBytes,
    text_byte_length: offset,
    truncated: z.boolean(),
  }),
  z.strictObject({
    value_kind: z.literal("bytes"),
    bytes_hex: hexBytes,
    bytes_length: offset,
    truncated: z.boolean(),
  }),
  z.strictObject({ value_kind: z.literal("bool"), bool_value: z.boolean() }),
  z.strictObject({
    value_kind: z.literal("int"),
    integer_decimal: z.string(),
  }),
  z.strictObject({
    value_kind: z.literal("float"),
    /** `null` only for NaN and the infinities, which have no JSON number;
     * `float_bits_hex` then carries the exact value. */
    float_value: z.number().nullable(),
    float_bits_hex: hexBytes,
  }),
  z.strictObject({ value_kind: z.literal("none") }),
  z.strictObject({
    value_kind: z.literal("container"),
    container_kind: z.string(),
    element_count: offset,
  }),
  z.strictObject({ value_kind: z.literal("unknown"), tag_hex: z.string() }),
]);
export type NuitkaConstantValue = z.infer<typeof nuitkaConstantValueSchema>;

export const nuitkaConstantFactsSchema = z.strictObject({
  module_ref: uint32,
  index: uint32,
  // domain-vocabulary: per-value decode outcome defined by the constants
  // blob format, not an examined-coverage status.
  decoded: z.enum(["complete", "partial", "undecoded"]),
  source_offset: offset,
  value: nuitkaConstantValueSchema,
  limitations: z.array(z.string()),
});
export type NuitkaConstantFacts = z.infer<typeof nuitkaConstantFactsSchema>;

/**
 * Container-level Nuitka facts next to the inventory graph. Filled by the
 * inventory aggregation;
 * partial facts cannot masquerade as confirmed module or constant
 * observations because every status/count is explicit and `null` keeps
 * "not verifiable" separate from "absent".
 */
export const nuitkaInventoryPayloadSchema = z.strictObject({
  size: offset,
  archive_mode: z.enum(["none", "single-stream", "per-file-zstd", "unknown"]),
  checksum_layout: z.enum(["with-crc32", "without-crc32", "unknown"]),
});
export type NuitkaInventoryPayload = z.infer<
  typeof nuitkaInventoryPayloadSchema
>;

export const nuitkaInventoryModuleSchema = z.strictObject({
  /** Evidence-stable zero-based row index assigned by the aggregation over
   * all subjects sorted by (subject_occurrence_id, record_index). */
  module_ref: uint32,
  owner_occurrence_id: z.string(),
  /** Row index inside the source structure; can differ from module_ref. */
  record_index: uint32,
  module_name: z.string().nullable(),
  source_filename: z.string().nullable(),
  architecture: z.string().nullable(),
  module_kind: z.enum([
    "standalone-entry",
    "runtime-library",
    "compiled-module",
    "data",
    "unknown",
  ]),
  constant_blob: nuitkaConstantsBlobFactsSchema.nullable(),
  module_table: z
    .strictObject({
      /** Opaque native address fact, never resolved to a symbol. */
      function_pointer: z.string().nullable(),
      /** Opaque flag facts as hex tokens; no flag-name table is invented. */
      flags: z.array(z.string()),
      bytecode_index: offset.nullable(),
      bytecode_size: offset.nullable(),
    })
    .nullable(),
  protection: z.enum(["open-source", "commercial-data-hiding", "unknown"]),
  evidence_source: z.enum([
    "named-section",
    "pe-resource",
    "symbol",
    "carrier-layout",
    "constants-chunk",
    "module-table",
  ]),
  limitations: z.array(z.string()),
});
export type NuitkaInventoryModule = z.infer<typeof nuitkaInventoryModuleSchema>;

/**
 * Directory-level standalone structure facts. Only
 * actual occurrence IDs are referenced; the directory root itself is never a
 * Nuitka occurrence. Roles without verifiable evidence stay out of every
 * list and are noted in `limitations` — never guessed from file extensions.
 * The directory-level compile mode is held once by the inventory's top-level
 * `compile_mode` field and is deliberately not repeated here.
 */
export const nuitkaStandaloneFactsSchema = z.strictObject({
  entry_occurrence_id: z.string().nullable(),
  module_occurrence_ids: z.array(z.string()),
  runtime_occurrence_ids: z.array(z.string()),
  data_occurrence_ids: z.array(z.string()),
  evidence_source: z.array(z.string()),
  limitations: z.array(z.string()),
});
export type NuitkaStandaloneFacts = z.infer<typeof nuitkaStandaloneFactsSchema>;

export const nuitkaInventorySchema = z.strictObject({
  format_id: z.literal("nuitka"),
  scope: z.enum(["root", "directory", "members"]),
  subject_occurrence_ids: z.array(z.string()),
  layout_family: z.enum(["kax-kay-stream", "toc"]).nullable(),
  carrier: z
    .enum([
      "appended-tail",
      "pe-certificate-overlay",
      "elf-section",
      "macho-section",
      "pe-resource",
      "pe-section",
    ])
    .nullable(),
  compile_mode: z
    .enum(["onefile", "standalone", "module", "accelerated", "unknown"])
    .nullable(),
  nuitka_version: z.string().nullable(),
  python_version: z.string().nullable(),
  entry_module: z.string().nullable(),
  payload: nuitkaInventoryPayloadSchema.nullable(),
  constants_blob: nuitkaConstantsBlobFactsSchema.nullable(),
  /** Directory-scoped standalone facts; root/members stay null. */
  standalone: nuitkaStandaloneFactsSchema.nullable(),
  modules: z.array(nuitkaInventoryModuleSchema),
  constants: z.array(nuitkaConstantFactsSchema),
  unattributed_constant_blobs: z.array(nuitkaConstantsBlobFactsSchema),
  module_listing: z.strictObject({
    // domain-vocabulary: per-blob listing outcome defined by the constants
    // blob format, not an examined-coverage status.
    status: z.enum(["complete", "truncated", "unknown"]),
    declared_count: offset.nullable(),
    examined_count: z.number().int().nonnegative(),
    limitations: z.array(z.string()),
  }),
  constant_decoding: z.strictObject({
    // domain-vocabulary: per-blob decode outcome defined by the constants
    // blob format, not an examined-coverage status.
    status: z.enum(["complete", "partial", "undecoded"]),
    decoded_count: z.number().int().nonnegative(),
    partial_count: z.number().int().nonnegative(),
    undecoded_count: z.number().int().nonnegative(),
    limitations: z.array(z.string()),
  }),
  limitations: z.array(z.string()),
  unknowns: z.array(z.string()),
});
export type NuitkaInventory = z.infer<typeof nuitkaInventorySchema>;

/** Pre-aggregation module facts: occurrence and row references are owned by
 * the aggregation, so a draft carries the source row order only. */
export interface NuitkaInventoryModuleDraft extends Omit<
  NuitkaInventoryModule,
  "module_ref" | "owner_occurrence_id"
> {}

/** Reader-produced root facts without occurrence identities: the inventory
 * scan owns subject/owner occurrence IDs and module_ref assignment. */
export interface NuitkaInventoryDraft {
  readonly layout_family: NuitkaInventory["layout_family"];
  readonly carrier: NuitkaInventory["carrier"];
  readonly compile_mode: NuitkaInventory["compile_mode"];
  readonly nuitka_version: string | null;
  readonly python_version: string | null;
  readonly entry_module: string | null;
  readonly payload: NuitkaInventoryPayload | null;
  readonly constants_blob: NuitkaConstantsBlobFacts | null;
  readonly modules: readonly NuitkaInventoryModuleDraft[];
  /** Constant facts keyed by their owning module's source name; the
   * aggregation maps names to module_ref values. */
  readonly constants: readonly {
    readonly module_name: string;
    readonly index: number;
    readonly decoded: NuitkaConstantFacts["decoded"];
    readonly source_offset: number;
    readonly value: NuitkaConstantValue;
    readonly limitations: readonly string[];
  }[];
  readonly unattributed_constant_blobs: readonly NuitkaConstantsBlobFacts[];
  readonly module_listing: NuitkaInventory["module_listing"];
  readonly constant_decoding: NuitkaInventory["constant_decoding"];
  readonly limitations: readonly string[];
  readonly unknowns: readonly string[];
}

/**
 * Basic Nuitka counts in the inventory summary view:
 * layout, carrier, compile mode, member and limitation counts.
 * When the retained Evidence carries the paggable `InventorySet.nuitka`
 * facts, the remaining fields are exact projections of those facts —
 * never recounts — and the basic fields mirror the retained root facts.
 */
export const nuitkaInventorySummarySchema = z.strictObject({
  layout_family: z.enum(["kax-kay-stream", "toc"]).nullable(),
  carrier: z
    .enum([
      "appended-tail",
      "pe-certificate-overlay",
      "elf-section",
      "macho-section",
      "pe-resource",
      "pe-section",
    ])
    .nullable(),
  compile_mode: z
    .enum(["onefile", "standalone", "module", "accelerated", "unknown"])
    .nullable(),
  member_count: z.number().int().nonnegative(),
  limitation_count: z.number().int().nonnegative(),
  // Present only when InventorySet.nuitka is retained.
  scope: z.enum(["root", "directory", "members"]).exactOptional(),
  subject_count: z.number().int().nonnegative().exactOptional(),
  nuitka_version: z.string().nullable().exactOptional(),
  python_version: z.string().nullable().exactOptional(),
  entry_module: z.string().nullable().exactOptional(),
  payload_size: offset.nullable().exactOptional(),
  archive_mode: z
    .enum(["none", "single-stream", "per-file-zstd", "unknown"])
    .exactOptional(),
  checksum_layout: z
    .enum(["with-crc32", "without-crc32", "unknown"])
    .exactOptional(),
  module_count: z.number().int().nonnegative().exactOptional(),
  constant_count: z.number().int().nonnegative().exactOptional(),
  unattributed_blob_count: z.number().int().nonnegative().exactOptional(),
  // domain-vocabulary: per-blob listing outcome defined by the constants
  // blob format, not an examined-coverage status.
  module_listing_status: z
    .enum(["complete", "truncated", "unknown"])
    .exactOptional(),
  // domain-vocabulary: per-blob decode outcome defined by the constants
  // blob format, not an examined-coverage status.
  constant_decoding_status: z
    .enum(["complete", "partial", "undecoded"])
    .exactOptional(),
  protection: z
    .enum(["open-source", "commercial-data-hiding", "unknown"])
    .nullable()
    .exactOptional(),
});

/**
 * Per-member CRC status inside one extraction result:
 * only members the caller selected and the extraction reader actually opened
 * appear; a member whose layout declares no CRC stays `not-declared`, never
 * reported as verified.
 */
export const nuitkaMemberCheckSchema = z.strictObject({
  occurrence_id: z.string().regex(/^occ_[a-f0-9]{64}$/u),
  status: z.enum(["matched", "not-declared", "mismatched"]),
  algorithm: z.literal("crc32").nullable(),
});
export type NuitkaMemberCheckFact = z.infer<typeof nuitkaMemberCheckSchema>;

/** Extraction-scoped Nuitka facts carried next to the extraction result. */
export const nuitkaExtractionFactsSchema = z.strictObject({
  member_checks: z.array(nuitkaMemberCheckSchema),
  limitations: z.array(z.string()),
});
export type NuitkaExtractionFacts = z.infer<typeof nuitkaExtractionFactsSchema>;
