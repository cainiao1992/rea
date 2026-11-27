/** Domain tests for the constants-blob module decoder. */
import { describe, expect, it } from "vitest";

import {
  bytecodeChunkPart,
  commercialProtectedConstantsBlob,
  constantValuesChunkPart,
  constantsBlobWithHeader,
  constantsChunkRecord,
  constantsStream,
  emptyBytecodeChunkRegion,
  fixtureCrc32,
  legacyConstantsBlobBody,
  moduleTableChunkPart,
  NUITKA_BYTECODE_CHUNK_NAME,
  NUITKA_MODULE_TABLE_CHUNK_NAME,
  type NuitkaFixtureChunk,
  type NuitkaFixtureConstant,
} from "./NuitkaStream.fixture.js";
import {
  NUITKA_CONSTANTS_VALUE_COUNT_BYTES,
  NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME,
} from "./NuitkaWireFormat.js";

const DECODER_SPECIFIER: string = "./NuitkaModuleDecoder.js";

type NuitkaConstantFact = {
  readonly moduleRef: string | null;
  readonly index: number;
  readonly valueKind:
    | "text"
    | "bytes"
    | "bool"
    | "int"
    | "float"
    | "none"
    | "container"
    | "unknown";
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
  readonly textHex?: string;
  readonly textByteLength?: number;
  readonly truncated?: boolean;
  readonly bytesHex?: string;
  readonly floatBitsHex?: string;
};

type NuitkaChunkFact = {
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
};

type NuitkaModuleFact = {
  readonly name: string;
  readonly flags: number;
  readonly bytecodeIndex: number;
  readonly bytecodeSize: number;
  readonly functionPointer: bigint | null;
};

type NuitkaModuleDecodeResult = {
  readonly moduleListing: "decoded" | "partial" | "unknown";
  readonly protection: "open-source" | "commercial-data-hiding" | "unknown";
  readonly crcStatus: "verified" | "mismatch" | "absent" | "unverified";
  readonly chunkCount: number | null;
  readonly modules: readonly NuitkaModuleFact[];
  readonly constants: readonly NuitkaConstantFact[];
  readonly bytecodeChunk: {
    readonly exists: boolean;
    readonly size: number;
    readonly codeObjectCount: number | null;
  } | null;
  readonly chunks: readonly NuitkaChunkFact[];
  readonly declaredModuleCount: number | null;
  readonly moduleTableStatus: "recovered" | "partial" | "unknown";
  readonly limitations: readonly string[];
  readonly listingLimitations: readonly string[];
  readonly decodingLimitations: readonly string[];
  readonly limit: NuitkaModuleDecodeLimit | null;
};

type NuitkaModuleDecodeLimit = {
  readonly parameter:
    | "artifact_limits.nuitka.module_count"
    | "artifact_limits.nuitka.constant_count"
    | "artifact_limits.nuitka.constant_value_bytes";
  readonly unit: "count" | "bytes";
  readonly maximum: number;
  readonly required: number;
};

type NuitkaModuleDecoderModule = {
  readonly decodeNuitkaConstantsBlob: (
    blob: Buffer,
    options?: {
      readonly declaredCrc32?: number;
      readonly declaredSize?: number;
      readonly limits?: {
        readonly module_count: number;
        readonly constant_count: number;
        readonly constant_value_bytes: number;
        readonly constant_nesting_depth: number;
      };
    },
  ) => Promise<NuitkaModuleDecodeResult>;
};

const loadDecoder = async (): Promise<NuitkaModuleDecoderModule> =>
  (await import(DECODER_SPECIFIER)) as NuitkaModuleDecoderModule;

const chunk = (name: string, part: Buffer): NuitkaFixtureChunk => ({
  name,
  part,
});

describe("constants blob chunk stream decoding", () => {
  it("decodes a complete stream and reports the bytecode chunk without its content or a code-object count", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const bytecodeContent = Buffer.alloc(48, 0xbc);
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(3, bytecodeContent)),
      chunk(NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME, constantValuesChunkPart([])),
      chunk(NUITKA_MODULE_TABLE_CHUNK_NAME, moduleTableChunkPart([])),
      chunk("hello", constantValuesChunkPart([])),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.moduleListing).toBe("decoded");
    expect(result.protection).toBe("open-source");
    expect(result.chunkCount).toBe(4);
    expect(result.bytecodeChunk).not.toBeNull();
    if (result.bytecodeChunk !== null) {
      // Only existence and size may be published. The part opens with a
      // u16 count of Nuitka blob-spec values, not of code objects, so the
      // code-object count stays unknown; the part itself never surfaces
      // as content (no `.pyc` export).
      expect(result.bytecodeChunk.exists).toBe(true);
      expect(result.bytecodeChunk.size).toBe(
        NUITKA_CONSTANTS_VALUE_COUNT_BYTES + bytecodeContent.length + 1,
      );
      expect(result.bytecodeChunk.codeObjectCount).toBeNull();
      expect(Object.keys(result.bytecodeChunk)).toEqual([
        "exists",
        "size",
        "codeObjectCount",
      ]);
    }
    expect(JSON.stringify(result)).not.toContain(
      bytecodeContent.toString("hex"),
    );
    expect(result.limitations.join("\n")).toMatch(/declares 3 values/);
  });

  it("decodes the synthesized module table entries", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk(
        NUITKA_MODULE_TABLE_CHUNK_NAME,
        moduleTableChunkPart([
          {
            name: "hello",
            flags: 0x01,
            bytecodeIndex: 0,
            bytecodeSize: 48,
            functionPointer: 0x1000n,
          },
        ]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.moduleListing).toBe("decoded");
    expect(result.modules).toHaveLength(1);
    const entry = result.modules[0];
    expect(entry?.name).toBe("hello");
    expect(entry?.flags).toBe(0x01);
    expect(entry?.bytecodeIndex).toBe(0);
    expect(entry?.bytecodeSize).toBe(48);
    expect(entry?.functionPointer).toBe(0x1000n);
  });

  it("does not publish a module whose bytecode size is beyond the exact integer range", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk(
        NUITKA_MODULE_TABLE_CHUNK_NAME,
        moduleTableChunkPart([
          {
            name: "huge",
            flags: 0,
            bytecodeIndex: 0,
            bytecodeSize: 9007199254740993n,
            functionPointer: 0n,
          },
        ]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.modules).toEqual([]);
    expect(result.moduleTableStatus).not.toBe("recovered");
    expect(result.limitations.join("\n")).toMatch(/"huge".*bytecode size/u);
  });

  it("reports a truncated known value as truncated, not as an unknown tag", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    // The part is `[u16 count][bool tag][bool value][end tag]`: dropping
    // the last two bytes keeps the known tag but loses its value byte.
    const part = constantValuesChunkPart([{ kind: "bool", value: true }]);
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk("app.main", part.subarray(0, part.length - 2)),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.constants).toEqual([]);
    expect(result.limitations.join("\n")).toMatch(/truncated/u);
    expect(result.limitations.join("\n")).not.toMatch(/unknown value tag/u);
  });

  it("rejects an out-of-bounds chunk size instead of inferring a count (13)", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      { name: "bad", part: Buffer.alloc(8), sizeOverride: 0xfffffff0 },
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.moduleListing).toBe("unknown");
    expect(result.chunkCount).toBeNull();
    expect(result.limitations.length).toBeGreaterThan(0);
    expect(result.modules).toEqual([]);
  });

  it("rejects duplicate chunk names and keeps the stream unknown (13)", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk("hello", constantValuesChunkPart([])),
      chunk("hello", constantValuesChunkPart([])),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.moduleListing).toBe("unknown");
    expect(result.limitations.length).toBeGreaterThan(0);
    expect(result.modules).toEqual([]);
  });
});

// Nuitka 4.3.5 writes `[name NUL][u32 size][u16 value count][values][end
// tag]` records with no terminator and stores `__constants` under an empty
// name; these cases pin that layout against the older synthesized one.
describe("constants blob real chunk layout", () => {
  it("treats an empty chunk name as the __constants chunk, never as a terminator", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(
        NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME,
        constantValuesChunkPart([{ kind: "none" }]),
      ),
      chunk("hello", constantValuesChunkPart([{ kind: "bool", value: true }])),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.moduleListing).toBe("decoded");
    expect(result.chunkCount).toBe(2);
    expect(
      result.chunks.map((entry) => [entry.name, entry.declaredValueCount]),
    ).toEqual([
      ["", 1],
      ["hello", 1],
    ]);
    // The empty-named chunk belongs to no module: its value is declared
    // but never published as a module constant fact.
    expect(result.constants.map((fact) => fact.moduleRef)).toEqual(["hello"]);
    expect(result.limitations.join("\n")).toMatch(
      /__constants chunk declares 1 value/,
    );
  });

  it("walks past the empty-named chunk to every later chunk and leaves values it cannot decode undecoded", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    // Real record and part framing around value bytes the scanner has no
    // synthesized tag for, as in every real 4.3.5 product.
    const opaque = Buffer.from([0x74]);
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1, opaque)),
      chunk(
        NUITKA_GLOBAL_CONSTANTS_CHUNK_NAME,
        bytecodeChunkPart(2, Buffer.concat([opaque, opaque])),
      ),
      chunk("__main__", bytecodeChunkPart(1, opaque)),
      chunk(".files", bytecodeChunkPart(1, opaque)),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.moduleListing).toBe("decoded");
    expect(result.chunkCount).toBe(4);
    expect(result.chunks.map((entry) => [entry.name, entry.kind])).toEqual([
      [".bytecode", "bytecode"],
      ["", "global-constants"],
      ["__main__", "constants"],
      [".files", "files"],
    ]);
    expect(result.chunks.map((entry) => entry.declaredValueCount)).toEqual([
      null,
      2,
      1,
      1,
    ]);
    // The chunk stream is complete although none of its values can be
    // decoded; the module fact says so instead of reading as "no
    // constants", and the name-based chunks publish no constant facts.
    expect(
      result.constants.map((fact) => [fact.moduleRef, fact.decoded]),
    ).toEqual([["__main__", "undecoded"]]);
    expect(result.limitations.join("\n")).toMatch(
      /__constants chunk declares 2 values/,
    );
    expect(result.limitations.join("\n")).toMatch(
      /\.files chunk declares 1 value/,
    );
  });

  it("rejects a chunk whose part cannot hold a value count and an end tag", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(0, Buffer.alloc(0))),
      {
        name: "tiny",
        part: Buffer.alloc(NUITKA_CONSTANTS_VALUE_COUNT_BYTES, 0x2e),
      },
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.moduleListing).toBe("unknown");
    expect(result.chunkCount).toBeNull();
    expect(result.limitations.length).toBeGreaterThan(0);
  });
});

describe("constant value decoding", () => {
  it("decodes text/bytes/int/float/bool/none with order and offsets", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk(
        "hello",
        constantValuesChunkPart([
          { kind: "none" },
          { kind: "bool", value: true },
          { kind: "int", decimal: "340282366920938463463374607431768211456" },
          { kind: "float", value: 2.5 },
          { kind: "text", value: "héllo" },
          { kind: "bytes", value: Buffer.from([1, 2, 3]) },
        ]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.constants).toHaveLength(6);
    const byIndex = new Map(result.constants.map((c) => [c.index, c]));
    expect(byIndex.get(0)?.valueKind).toBe("none");
    expect(byIndex.get(0)?.moduleRef).toBe("hello");
    expect(byIndex.get(1)?.valueKind).toBe("bool");
    expect(byIndex.get(1)?.boolValue).toBe(true);
    expect(byIndex.get(2)?.valueKind).toBe("int");
    expect(byIndex.get(2)?.intValue).toBe(
      "340282366920938463463374607431768211456",
    );
    expect(byIndex.get(3)?.valueKind).toBe("float");
    expect(byIndex.get(3)?.floatValue).toBe(2.5);
    expect(byIndex.get(4)?.valueKind).toBe("text");
    expect(byIndex.get(4)?.textValue).toBe("héllo");
    expect(byIndex.get(5)?.valueKind).toBe("bytes");
    expect(byIndex.get(5)?.bytesLength).toBe(3);
    for (const fact of result.constants) {
      expect(fact.decoded).toBe("complete");
      expect(Number.isInteger(fact.sourceOffset)).toBe(true);
    }
    const offsets = result.constants.map((c) => c.sourceOffset);
    expect([...offsets].sort((a, b) => a - b)).toEqual(offsets);
  });

  it("reports containers as type and count only, never expanded content", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk(
        "hello",
        constantValuesChunkPart([
          {
            kind: "container",
            container: "tuple",
            elementCount: 3,
            elements: [
              { kind: "int", decimal: "1" },
              { kind: "int", decimal: "2" },
              { kind: "int", decimal: "3" },
            ],
          },
        ]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.constants).toHaveLength(1);
    const container = result.constants[0];
    expect(container?.valueKind).toBe("container");
    expect(container?.containerKind).toBe("tuple");
    expect(container?.elementCount).toBe(3);
    expect(result.constants.filter((c) => c.valueKind === "int")).toHaveLength(
      0,
    );
  });

  it("keeps deeply nested containers as a truncated fact", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const deepElement = (depth: number): NuitkaFixtureConstant =>
      depth === 0
        ? { kind: "int", decimal: "7" }
        : {
            kind: "container",
            container: "list",
            elementCount: 1,
            elements: [deepElement(depth - 1)],
          };
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk(
        "hello",
        constantValuesChunkPart([
          {
            kind: "container",
            container: "list",
            elementCount: 1,
            elements: [deepElement(64)],
          },
        ]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.constants).toHaveLength(1);
    expect(result.constants[0]?.decoded).not.toBe("complete");
    expect(result.limitations.length).toBeGreaterThan(0);
  });

  it("stops at an unknown tag, keeps decoded facts, and leaves the rest undecoded (5.4.1.1)", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk(
        "hello",
        constantValuesChunkPart([
          { kind: "int", decimal: "1" },
          { kind: "unknown", tag: 0x63 },
          { kind: "int", decimal: "2" },
        ]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    // The chunk stream itself is complete; only its values stay undecoded.
    expect(result.moduleListing).toBe("decoded");
    expect(result.constants.length).toBeGreaterThanOrEqual(2);
    const unknown = result.constants.find((c) => c.valueKind === "unknown");
    expect(unknown?.unknownTag).toBe(0x63);
    expect(unknown?.decoded).toBe("undecoded");
    expect(result.limitations.length).toBeGreaterThan(0);
    // Facts after the unknown tag must not be invented.
    expect(
      result.constants.filter((c) => c.index > (unknown?.index ?? 0)),
    ).toHaveLength(0);
  });
});

describe("inventory aggregation facts (chunks, table status, value hex)", () => {
  it("reports chunk facts with blob-relative offsets, kinds, and declared counts", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const table = moduleTableChunkPart([
      {
        name: "hello",
        flags: 0x01,
        bytecodeIndex: 0,
        bytecodeSize: 64,
        functionPointer: 0x1000n,
      },
    ]);
    const values = constantValuesChunkPart([
      { kind: "int", decimal: "42" },
      { kind: "text", value: "hi" },
    ]);
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(2)),
      chunk(NUITKA_MODULE_TABLE_CHUNK_NAME, table),
      chunk("hello", values),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.chunkCount).toBe(3);
    expect(result.chunks).toHaveLength(3);
    expect(result.declaredModuleCount).toBe(1);
    expect(result.moduleTableStatus).toBe("recovered");
    const [bytecode, tableChunk, valuesChunk] = result.chunks;
    expect(bytecode).toMatchObject({
      name: NUITKA_BYTECODE_CHUNK_NAME,
      kind: "bytecode",
      offset: NUITKA_BYTECODE_CHUNK_NAME.length + 1 + 4,
      declaredValueCount: null,
    });
    expect(tableChunk).toMatchObject({
      name: NUITKA_MODULE_TABLE_CHUNK_NAME,
      kind: "module-table",
      declaredValueCount: null,
    });
    expect(valuesChunk).toMatchObject({
      name: "hello",
      kind: "constants",
      declaredValueCount: 2,
    });
    // Chunk offsets are blob-relative and the sizes cover their parts.
    expect(valuesChunk?.offset).toBeGreaterThan(tableChunk?.offset ?? 0);
    expect(bytecode?.size).toBe(NUITKA_CONSTANTS_VALUE_COUNT_BYTES + 64 + 1);
  });

  it("keeps exact byte representations for text/bytes/float values", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      chunk(
        "hello",
        constantValuesChunkPart([
          { kind: "text", value: "héllo" },
          { kind: "bytes", value: Buffer.from([1, 2, 3]) },
          { kind: "float", value: 2.5 },
        ]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    const byKind = new Map(result.constants.map((c) => [c.valueKind, c]));
    const text = byKind.get("text");
    expect(text?.textHex).toBe(Buffer.from("héllo", "utf8").toString("hex"));
    expect(text?.textByteLength).toBe(Buffer.from("héllo", "utf8").length);
    expect(text?.truncated).toBe(false);
    const bytes = byKind.get("bytes");
    expect(bytes?.bytesHex).toBe("010203");
    const float = byKind.get("float");
    const bits = Buffer.alloc(8);
    bits.writeDoubleLE(2.5);
    expect(float?.floatBitsHex).toBe(bits.toString("hex"));
  });

  it("marks a table that stops mid-entry as partial with its declared count", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const full = moduleTableChunkPart([
      {
        name: "hello",
        flags: 0,
        bytecodeIndex: 0,
        bytecodeSize: 8,
        functionPointer: 0x10n,
      },
    ]);
    // Two declared entries, bytes for one: the table stops mid-entry.
    const tablePart = Buffer.concat([
      Buffer.from([2, 0, 0, 0]),
      full.subarray(4),
    ]);
    const tableRecord = Buffer.concat([
      Buffer.from(NUITKA_MODULE_TABLE_CHUNK_NAME, "utf8"),
      Buffer.from([0]),
      Buffer.from([tablePart.length, 0, 0, 0]),
      tablePart,
    ]);
    const stream = Buffer.concat([
      constantsChunkRecord(
        chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(1)),
      ),
      tableRecord,
    ]);

    const result = await decodeNuitkaConstantsBlob(stream);

    expect(result.declaredModuleCount).toBe(2);
    expect(result.moduleTableStatus).toBe("partial");
    expect(result.modules).toHaveLength(1);
    expect(result.moduleListing).toBe("partial");
  });

  it("keeps chunk facts empty and table status unknown on a stream that cannot be fully parsed", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();

    const result = await decodeNuitkaConstantsBlob(legacyConstantsBlobBody());

    expect(result.chunks).toEqual([]);
    expect(result.declaredModuleCount).toBeNull();
    expect(result.moduleTableStatus).toBe("unknown");
    expect(result.moduleListing).toBe("unknown");
  });
});

describe("protection and incomplete-stream fail-closed", () => {
  it("reports the legacy 4.0.8 resource-3 blob as open-source with an unparseable stream", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const body = legacyConstantsBlobBody();

    const result = await decodeNuitkaConstantsBlob(body, {
      declaredCrc32: fixtureCrc32(body),
      declaredSize: body.length,
    });

    expect(result.protection).toBe("open-source");
    expect(result.crcStatus).toBe("verified");
    // The stream stops right after the empty `.bytecode` chunk: the count
    // stays null, never 1.
    expect(result.chunkCount).toBeNull();
    expect(result.moduleListing).toBe("unknown");
    expect(result.modules).toEqual([]);
    expect(result.constants).toEqual([]);
    expect(result.limitations.join("\n")).toMatch(/chunk/i);
  });

  it("refuses to publish content for the synthetic commercial protection marker", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const blob = commercialProtectedConstantsBlob();
    const body = blob.subarray(8);
    const declaredSize = body.readUInt32LE(4);

    const result = await decodeNuitkaConstantsBlob(body, {
      declaredCrc32: blob.readUInt32LE(0),
      declaredSize,
    });

    expect(result.protection).toBe("commercial-data-hiding");
    expect(result.modules).toEqual([]);
    expect(result.constants).toEqual([]);
    expect(result.bytecodeChunk).toBeNull();
    expect(result.limitations.length).toBeGreaterThan(0);
  });

  it("decodes the module-mode empty .bytecode chunk once the blob is bounded at its record end", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const blob = constantsChunkRecord(
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(0, Buffer.alloc(0))),
    );

    const result = await decodeNuitkaConstantsBlob(blob);

    expect(result.moduleListing).toBe("decoded");
    expect(result.crcStatus).toBe("absent");
    expect(result.chunkCount).toBe(1);
    expect(result.bytecodeChunk).toEqual({
      exists: true,
      size: NUITKA_CONSTANTS_VALUE_COUNT_BYTES + 1,
      codeObjectCount: null,
    });
    expect(result.modules).toEqual([]);
    expect(result.constants).toEqual([]);
  });

  it("stays unknown when carrier bytes follow the last chunk inside the blob span", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();

    // The byte after the empty record lies inside this span, so the span
    // does not end where the chunk stream ends.
    const result = await decodeNuitkaConstantsBlob(emptyBytecodeChunkRegion());

    expect(result.moduleListing).toBe("unknown");
    expect(result.crcStatus).toBe("absent");
    expect(result.chunkCount).toBeNull();
    expect(result.modules).toEqual([]);
    expect(result.constants).toEqual([]);
    expect(result.limitations.length).toBeGreaterThan(0);
  });

  it("stays unknown for an empty blob without fabricating facts", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();

    const result = await decodeNuitkaConstantsBlob(Buffer.alloc(0));

    expect(result.moduleListing).toBe("unknown");
    expect(result.chunkCount).toBeNull();
    expect(result.modules).toEqual([]);
    expect(result.constants).toEqual([]);
  });

  it("does not decrypt the commercial payload even with header facts present", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const blob = constantsBlobWithHeader(commercialProtectedConstantsBlob());

    const result = await decodeNuitkaConstantsBlob(blob.subarray(8), {
      declaredCrc32: blob.readUInt32LE(0),
      declaredSize: blob.readUInt32LE(4),
    });

    expect(result.protection).toBe("commercial-data-hiding");
    // `crcStatus` describes the caller-supplied outer CRC, which the header
    // above made correct; the mismatch that identified the marker is the
    // inner one behind the header, kept in the failure note.
    expect(result.crcStatus).toBe("verified");
    expect(result.constants).toEqual([]);
  });
});

describe("constants blob decode limits", () => {
  const LIMITS = {
    module_count: 100,
    constant_count: 100,
    constant_value_bytes: 100,
    constant_nesting_depth: 64,
  };
  const none = (): NuitkaFixtureConstant => ({ kind: "none" });
  const list = (
    elements: readonly NuitkaFixtureConstant[],
  ): NuitkaFixtureConstant => ({
    kind: "container",
    container: "list",
    elementCount: elements.length,
    elements,
  });

  it("stops at module_count before decoding values when module chunks outnumber it", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(NUITKA_BYTECODE_CHUNK_NAME, bytecodeChunkPart(0)),
      chunk("m.a", constantValuesChunkPart([none()])),
      chunk("m.b", constantValuesChunkPart([none()])),
      chunk("m.c", constantValuesChunkPart([none()])),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream, {
      limits: { ...LIMITS, module_count: 2 },
    });

    expect(result.limit).toEqual({
      parameter: "artifact_limits.nuitka.module_count",
      unit: "count",
      maximum: 2,
      required: 3,
    });
    expect(result.constants).toEqual([]);
  });

  it("stops the chunk walk at module_count instead of materializing every record", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream(
      Array.from({ length: 300 }, (_, index) =>
        chunk(`m${index}`, constantValuesChunkPart([none()])),
      ),
    );

    const result = await decodeNuitkaConstantsBlob(stream, {
      limits: { ...LIMITS, module_count: 5 },
    });

    expect(result.limit).toMatchObject({
      parameter: "artifact_limits.nuitka.module_count",
      maximum: 5,
    });
    expect(result.chunks).toEqual([]);
    expect(result.chunkCount).toBeNull();
  });

  it("stops at constant_count before decoding the chunk that exceeds it", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk("m.a", constantValuesChunkPart(Array.from({ length: 60 }, none))),
      chunk("m.b", constantValuesChunkPart(Array.from({ length: 60 }, none))),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream, {
      limits: { ...LIMITS, constant_count: 100 },
    });

    expect(result.limit).toEqual({
      parameter: "artifact_limits.nuitka.constant_count",
      unit: "count",
      maximum: 100,
      required: 120,
    });
  });

  it("stops at constant_value_bytes for one oversized text value", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const stream = constantsStream([
      chunk(
        "m",
        constantValuesChunkPart([{ kind: "text", value: "x".repeat(101) }]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream, {
      limits: { ...LIMITS, constant_value_bytes: 100 },
    });

    expect(result.limit).toEqual({
      parameter: "artifact_limits.nuitka.constant_value_bytes",
      unit: "bytes",
      maximum: 100,
      required: 101,
    });
  });

  it("uses constant_nesting_depth as the container ceiling instead of a fixed depth", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    // Three container levels against a ceiling of two: the third is the
    // first one past it.
    const stream = constantsStream([
      chunk(
        "m",
        constantValuesChunkPart([
          list([list([list([{ kind: "int", decimal: "7" }])])]),
        ]),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream, {
      limits: { ...LIMITS, constant_nesting_depth: 2 },
    });

    // Nesting past the ceiling keeps a truncated fact; it is not a budget stop.
    expect(result.limit).toBeNull();
    expect(result.constants[0]?.decoded).toBe("partial");
    expect(result.decodingLimitations.join("\n")).toMatch(
      /2-level nesting ceiling/,
    );
  });

  it("groups its notes by the fact they qualify and publishes each once", async () => {
    const { decodeNuitkaConstantsBlob } = await loadDecoder();
    const table = moduleTableChunkPart([]);
    const stream = constantsStream([
      chunk("m", constantValuesChunkPart([{ kind: "unknown", tag: 0x63 }])),
      chunk(
        NUITKA_MODULE_TABLE_CHUNK_NAME,
        table.subarray(0, table.length - 1),
      ),
    ]);

    const result = await decodeNuitkaConstantsBlob(stream, {
      declaredSize: stream.length + 1,
    });

    expect(result.listingLimitations).toHaveLength(1);
    expect(result.listingLimitations[0]).toMatch(/module table chunk/);
    expect(result.decodingLimitations).toHaveLength(1);
    expect(result.decodingLimitations[0]).toMatch(/unknown value tag/);
    // `limitations` is the ordered union: the blob-level size note, then
    // the two grouped notes in chunk order.
    expect(result.limitations).toEqual([
      expect.stringMatching(/contradicts the blob length/),
      result.decodingLimitations[0],
      result.listingLimitations[0],
    ]);
  });
});
