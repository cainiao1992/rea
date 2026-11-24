import { stat } from "node:fs/promises";
import { extname } from "node:path";

import { ARTIFACT_TOOL_CONTRACTS } from "../contracts/artifactToolContracts.js";
import { OPEN_BINARY_TOOL_CONTRACT } from "../contracts/openBinaryToolContract.js";
import { contractNamed } from "./contractCliDescription.js";
import type { CliSessionTarget } from "./contractCliDescriptionTypes.js";
import { registerContractCommand } from "./contractCommand.js";
import type { ContractCommandContext } from "./contractCommand.js";
import { PRODUCER_LIMITS_HELP } from "./producerLimitsOption.js";
import { runOnSessionTarget } from "./contractCommandRunners.js";
import { openableAppleBundleExtension } from "../domain/apple/appleBundleTypes.js";
import { absoluteCallerPath } from "../filesystem/callerPath.js";
import { projectAnalysisError } from "../domain/analysisErrorProjection.js";
import { publishCliAnalysisEvidence } from "./analysisEvidenceDelivery.js";
import {
  inspectDirectoryArtifact,
  type DirectoryArtifactInspectionInput,
} from "../application/artifacts/DirectoryArtifactInspection.js";

import type { DirectAnalysis } from "../composition/directAnalysis.js";
import { createArtifactExtractionDestination } from "../application/artifacts/ArtifactExtractionDestination.js";
import { registerArtifactComparisonCommand } from "./artifactComparisonCommand.js";
import type { Logger } from "pino";
import type { CliInstance } from "./types.js";

export const registerArtifactCommands = (
  cli: CliInstance,
  logger: Logger,
  runProviderAnalysis: DirectAnalysis["runProviderAnalysis"],
  environment: Readonly<NodeJS.ProcessEnv>,
): void => {
  registerInventoryCommands(cli, logger, runProviderAnalysis);
  registerArtifactComparisonCommand(cli, logger, environment);
  registerAppleBundleCommands(cli, logger, runProviderAnalysis);
};

const TARGET_DESCRIPTION = "Application or package path";

/**
 * Inspect also takes a plain non-bundle directory through its one-shot
 * route; both inspect-artifact routes must take the same positional shape,
 * so they share one spelling verbatim. Extraction has no directory route.
 */
const INSPECT_TARGET_DESCRIPTION =
  "Application, package, or plain directory path";

/**
 * The artifact as an MCP client opens it: an ESP flash dump is selected with
 * `open_binary`'s format and flash fields.
 */
const artifactTarget = {
  description: TARGET_DESCRIPTION,
  open: {
    contract: OPEN_BINARY_TOOL_CONTRACT,
    fields: {
      format: {
        name: "targetFormat",
        values: ["esp-flash-image"],
        description:
          "Read the target as an ESP flash dump; required with --flash-offset or --partition-table-offset",
      },
      flash_offset: {
        description: "Flash address (0xhex) of the dump's first byte",
      },
      partition_table_offset: {
        description:
          "Flash address (0xhex, a multiple of 0x1000) of the partition table; disables the table scan",
      },
    },
  },
} as const satisfies CliSessionTarget;

const artifactFields = {
  artifact_limits: {
    description:
      "JSON artifact producer admissions: bun, dotnet_bundle, node_sea, godot, nuitka, android_sparse_image, android_super_image, android_vbmeta, media_asset, android_dtbo, swf, and expanded_bytes. Omitted fields keep defaults; changes apply on the next call without restart. Independent of summary/paging and client delivery limits.",
  },
  integrity_policy: {
    description: "Behavior when declared artifact integrity does not match",
  },
} as const;

/** Inventory and extraction run on the artifact the CLI opens. */
const registerInventoryCommands = (
  cli: CliInstance,
  logger: Logger,
  runProviderAnalysis: DirectAnalysis["runProviderAnalysis"],
): void => {
  const run = runOnSessionTarget(runProviderAnalysis, logger);
  registerContractCommand(
    cli,
    logger,
    contractNamed(ARTIFACT_TOOL_CONTRACTS, "inspect_artifact"),
    {
      description:
        "Inspect one artifact and return all available observations and next probes",
      sessionTarget: {
        ...artifactTarget,
        description: INSPECT_TARGET_DESCRIPTION,
      } as const satisfies CliSessionTarget,
      jsonText: ["artifact_limits"],
      fields: artifactFields,
      omit: { path: "The positional target is the selected file or directory" },
      evidenceDelivery: true,
    },
    // Standalone directories are CLI-only: a plain non-bundle directory
    // path takes the one-shot directory route without opening a session;
    // every other target keeps the session target the MCP tools share.
    async (input, context) => {
      if (await takesPlainDirectoryTarget(input))
        return runDirectoryInspectArtifact(input, context);
      return run(input, context);
    },
  );
  registerContractCommand(
    cli,
    logger,
    contractNamed(ARTIFACT_TOOL_CONTRACTS, "extract_artifact"),
    {
      description:
        "Extract all or selected regular artifact contents safely; DMG extraction is unavailable",
      sessionTarget: artifactTarget,
      jsonText: ["artifact_limits"],
      fields: {
        ...artifactFields,
        occurrence_ids: {
          name: "occurrenceId",
          description:
            "Inventory occurrence ID to extract (repeatable); omit to extract all regular entries",
        },
      },
      evidenceDelivery: true,
    },
    (input, context) =>
      run(
        {
          ...input,
          output_root: createArtifactExtractionDestination(input.output_root),
        },
        context,
      ),
  );
};

/** Select the directory route only for a plain non-bundle directory. An
 * openable Apple bundle keeps the session route that opens its program
 * file, whatever trailing separator the caller typed. */
const takesPlainDirectoryTarget = async (
  values: Readonly<Record<string, unknown>>,
): Promise<boolean> => {
  const { path } = values;
  if (typeof path !== "string") return false;
  try {
    if (!(await stat(path)).isDirectory()) return false;
    // `extname` sees no extension behind a trailing separator
    // ("Fixture.app/"), so the separators are dropped first. Other Apple
    // bundle types take this route too: the session route inventories any
    // directory as a tree (ArtifactPathInspection), so refusing them here
    // would change `main`'s answer instead of preserving it.
    const extension = extname(path.replace(/[\\/]+$/u, ""));
    return openableAppleBundleExtension(extension) === undefined;
  } catch {
    return false;
  }
};

/**
 * One-shot inspect_artifact over the plain directory the caller named. The
 * session target stays untouched: MCP keeps `open_binary`'s file/bundle
 * admission, and this route never opens a session.
 */
const runDirectoryInspectArtifact = async (
  input: object,
  context: ContractCommandContext,
): Promise<unknown> => {
  const { sessionTarget, signal, delivery } = context;
  if (sessionTarget === undefined)
    throw new Error("inspect_artifact declares no directory target");
  const result = await inspectDirectoryArtifact(
    absoluteCallerPath(sessionTarget),
    input as DirectoryArtifactInspectionInput,
    { signal },
  );
  if (result.ok)
    return delivery === undefined
      ? result.value
      : publishCliAnalysisEvidence(result, {
          operation: "inspect_artifact",
          signal,
          detail: delivery.detail,
          evidenceOutput: delivery.evidenceOutput,
        });
  const failure = {
    error: "Analysis failed",
    ...projectAnalysisError(result.error),
  };
  return delivery === undefined
    ? failure
    : publishCliAnalysisEvidence(
        { ok: false, error: failure },
        {
          operation: "inspect_artifact",
          signal,
          detail: delivery.detail,
          evidenceOutput: delivery.evidenceOutput,
        },
      );
};

/**
 * Apple bundle resource commands. Each operation runs on the bundle or
 * Mach-O an MCP session holds open, so the CLI opens it as the session
 * target and passes the rest of the contract input.
 */
const registerAppleBundleCommands = (
  cli: CliInstance,
  logger: Logger,
  runProviderAnalysis: DirectAnalysis["runProviderAnalysis"],
): void => {
  const run = runOnSessionTarget(runProviderAnalysis, logger);
  const contract = <
    Name extends (typeof ARTIFACT_TOOL_CONTRACTS)[number]["name"],
  >(
    name: Name,
  ) => contractNamed(ARTIFACT_TOOL_CONTRACTS, name);
  registerContractCommand(
    cli,
    logger,
    contract("inspect_keyed_archive"),
    {
      description:
        "Inspect a Foundation keyed archive as an object-reference graph",
      sessionTarget: {
        description: "Foundation plist archive or Apple app bundle",
      },
      positionals: ["path"],
      fields: {
        path: {
          name: "archive",
          description: "Relative archive path when the target is a bundle",
        },
        root: { description: "Named $top archive root" },
        offset: { description: "First original object-table index" },
        limit: { description: "Maximum object-table entries to return" },
      },
    },
    run,
  );
  registerContractCommand(
    cli,
    logger,
    contract("trace_dylib_resolution"),
    {
      description:
        "Trace dyld load-path resolution for a Mach-O or every executable in an app bundle",
      sessionTarget: { description: "Mach-O file or Apple .app bundle path" },
      fields: {
        roots: {
          name: "root",
          description:
            "Process root relative to the bundle or the Mach-O's directory (repeatable)",
        },
        architecture: { description: "Trace only this slice of each root" },
      },
    },
    run,
  );
  registerContractCommand(
    cli,
    logger,
    contract("inspect_asset_catalog"),
    {
      description: "Inspect compiled Apple asset catalog metadata",
      sessionTarget: { description: "Apple .app bundle path" },
      jsonText: ["producer_limits"],
      fields: {
        offset: { description: "First metadata record" },
        limit: { description: "Maximum records to return" },
        producer_limits: { description: PRODUCER_LIMITS_HELP },
      },
    },
    run,
  );
  registerContractCommand(
    cli,
    logger,
    contract("decode_interface_builder"),
    {
      description:
        "Decode compiled storyboard and nib archives from an app bundle",
      sessionTarget: { description: "Apple .app bundle path" },
      fields: {
        max_documents: { description: "Maximum archives to decode" },
        max_objects: { description: "Maximum graph objects" },
        max_connections: { description: "Maximum decoded connections" },
      },
      omit: {
        detail:
          "One-shot output is complete Evidence; this command has no summary delivery",
      },
    },
    run,
  );
};
