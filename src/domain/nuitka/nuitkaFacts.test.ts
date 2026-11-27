import { crc32 } from "node:zlib";
import { describe, expect, it } from "vitest";

import { artifactInventoryResultSchema } from "../artifactGraph.js";
import {
  constantsBlobWithHeader,
  legacyConstantsBlobBody,
} from "./NuitkaStream.fixture.js";
import { NUITKA_VERSION_BOUNDARIES } from "./NuitkaWireFormat.js";

const legacyInventory = {
  manifest: {
    manifest_id: `agm_${"b".repeat(64)}`,
    root_artifact_id: `art_${"a".repeat(64)}`,
    root_sha256: "c".repeat(64),
    root_format: "pyinstaller",
    graph_sha256: "d".repeat(64),
    node_count: 1,
    occurrence_count: 1,
    edge_count: 0,
  },
  nodes: [
    {
      artifact_id: `art_${"a".repeat(64)}`,
      format: "file",
      sha256: "c".repeat(64),
      size: 0,
      media_type: null,
      architecture: null,
      content_state: "materialized",
      limitations: [],
    },
  ],
  occurrences: [
    {
      occurrence_id: `occ_${"e".repeat(64)}`,
      artifact_id: `art_${"a".repeat(64)}`,
      parent_occurrence_id: null,
      logical_path: "app.py",
      entry_kind: "file",
      artifact_kind: "resource",
      artifact_format: "file",
      declared_size: 0,
      compressed_size: 0,
      executable: false,
      encrypted: false,
      hash_status: "verified",
      source_location: null,
      limitations: [],
    },
  ],
  edges: [],
  provenance: [],
  coverage: { scope: "root", status: "complete" },
  integrity_contradictions: [],
  limitations: [],
} as const;

describe("nuitka version boundary table", () => {
  it("records the kax-kay-stream range 1.9.7–4.3.5 without version-guessed field sets", () => {
    const boundary = NUITKA_VERSION_BOUNDARIES.find(
      (record) => record.feature === "kax-kay-stream",
    );
    expect(boundary?.support).toBe("supported");
    expect(boundary?.nuitkaVersions).toBe("1.9.7 – 4.3.5");
    expect(boundary?.notes).toMatch(/never the version number/i);
  });

  it("gates per-member CRC on the caching parameter, never the version", () => {
    const boundary = NUITKA_VERSION_BOUNDARIES.find(
      (record) => record.feature === "per-member-crc",
    );
    expect(boundary?.support).toBe("supported");
    expect(boundary?.nuitkaVersions).toMatch(/caching builds only/i);
    expect(boundary?.notes).toMatch(/never the version number/i);
  });

  it("scopes RT_RCDATA 27/3 and the constants CRC header to ≤4.0.8 Windows builds", () => {
    for (const feature of [
      "pe-rcdata-resources",
      "constants-blob-crc-header",
    ]) {
      const boundary = NUITKA_VERSION_BOUNDARIES.find(
        (record) => record.feature === feature,
      );
      expect(boundary?.support).toBe("supported");
      expect(boundary?.nuitkaVersions).toContain("4.0.8");
      expect(boundary?.notes).toMatch(/never the version number|absent/i);
    }
  });

  it("limits TOC support to develop 4.4rc12 commit e241721a", () => {
    const supported = NUITKA_VERSION_BOUNDARIES.find(
      (record) =>
        record.feature === "toc-layout" && record.support === "supported",
    );
    expect(supported?.nuitkaVersions).toContain("4.4rc12");
    expect(supported?.nuitkaVersions).toContain("e241721a");
  });

  it("marks release TOCs and unknown revisions explicitly unsupported", () => {
    const unsupported = NUITKA_VERSION_BOUNDARIES.filter(
      (record) => record.support === "unsupported",
    );
    expect(unsupported.map((record) => record.id)).toEqual([
      "toc-stable-release",
      "unknown-revision",
    ]);
    for (const record of unsupported)
      expect(record.nuitkaVersions.length).toBeGreaterThan(0);
  });
});

describe("legacy constants blob resource-3 header facts", () => {
  // Real 4.0.8 module resource 3: [u32 crc32][u32 size] header verified
  // against the body, size exactly matching the resource length.
  it("carries a CRC header whose fields match the body exactly", () => {
    const body = legacyConstantsBlobBody();
    const blob = constantsBlobWithHeader(body);

    expect(blob.readUInt32LE(4)).toBe(body.length);
    expect(blob.readUInt32LE(0)).toBe(crc32(body) >>> 0);
    expect(blob.length).toBe(8 + body.length);
  });
});

describe("nuitka container facts in persisted inventory", () => {
  it("parses legacy inventory evidence without any nuitka field", () => {
    const parsed = artifactInventoryResultSchema.parse(legacyInventory);

    expect("nuitka" in parsed).toBe(false);
    expect(parsed.manifest.root_format).toBe("pyinstaller");
    expect(parsed.occurrences[0]?.logical_path).toBe("app.py");
  });

  it("rejects unknown fields next to legacy inventory facts", () => {
    expect(
      artifactInventoryResultSchema.safeParse({
        ...legacyInventory,
        nuitka_unknown: {},
      }).success,
    ).toBe(false);
  });

  it("reserves the optional nuitka container facts field", () => {
    const parsed = artifactInventoryResultSchema.safeParse({
      ...legacyInventory,
      nuitka: {
        format_id: "nuitka",
        scope: "root",
        subject_occurrence_ids: [],
        layout_family: null,
        carrier: null,
        compile_mode: null,
        nuitka_version: null,
        python_version: null,
        entry_module: null,
        payload: null,
        constants_blob: null,
        standalone: null,
        modules: [],
        constants: [],
        unattributed_constant_blobs: [],
        module_listing: {
          status: "unknown",
          declared_count: null,
          examined_count: 0,
          limitations: [],
        },
        constant_decoding: {
          status: "undecoded",
          decoded_count: 0,
          partial_count: 0,
          undecoded_count: 0,
          limitations: [],
        },
        limitations: [],
        unknowns: [],
      },
    });

    expect(
      parsed.success,
      "nuitka must be an accepted optional inventory field",
    ).toBe(true);
    expect(parsed.success && "nuitka" in parsed.data).toBe(true);
  });
});
