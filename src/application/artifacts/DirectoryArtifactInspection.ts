/** One-shot inspect_artifact over a plain local directory path.
 * Standalone directory analysis is CLI-only: MCP sessions keep
 * `open_binary`'s file/bundle admission, so this service is never a
 * session route. It reuses the same inventory producer and Evidence shape
 * as the file route (`inventory_artifact` substep inside an
 * `inspect_artifact` execution), keeping `root_format="directory"` and the
 * directory-scoped Nuitka facts intact.
 */

import { scanCanonicalArtifactInventoryInScope } from "../../artifacts/inventory/scanCanonical.js";
import { absoluteCallerPath } from "../../filesystem/callerPath.js";
import {
  resolveArtifactSourcePath,
  ArtifactResourceScope,
} from "../../resources/index.js";
import { artifactInventoryResultSchema } from "../../domain/artifactGraph.js";
import {
  cancelledBy,
  AnalysisOutputError,
} from "../../domain/analysisErrorCore.js";
import { classifyProviderFailure } from "../../providers/classifyProviderFailure.js";
import { ARTIFACT_GRAPH_PROVIDER } from "../../domain/investigationProviders.js";
import { createEvidence, type Evidence } from "../../domain/evidence.js";
import {
  artifactInspectionSources,
  createArtifactInspection,
} from "../../domain/artifactInspection.js";
import {
  createAnalysisExecutionEvidence,
  type AnalysisObservation,
} from "../../domain/analysisObservation.js";
import { freezeJsonSnapshot } from "../../domain/immutableJson.js";
import {
  resolveArtifactReaderLimits,
  type ArtifactReaderLimitsInput,
} from "../../domain/artifactReaderLimits.js";
import type { ArtifactIntegrityPolicyName } from "../../domain/artifactIntegrityPolicy.js";
import type { AnalysisError } from "../../domain/analysisErrorBase.js";
import { err, ok, type Result } from "../../domain/result.js";
import { stat } from "node:fs/promises";

export interface DirectoryArtifactInspectionInput {
  readonly integrity_policy: ArtifactIntegrityPolicyName;
  readonly artifact_limits?: ArtifactReaderLimitsInput | undefined;
}

/** Inspect one plain directory and return the complete inspection Evidence. */
export const inspectDirectoryArtifact = async (
  path: string,
  input: DirectoryArtifactInspectionInput,
  options: { readonly signal?: AbortSignal } = {},
): Promise<Result<Evidence, AnalysisError>> => {
  const { signal } = options;
  const admitted = await stat(path).then(
    (metadata) => ({ ok: true as const, value: metadata }),
    (cause: unknown) => ({ ok: false as const, cause }),
  );
  if (!admitted.ok)
    return err(
      new AnalysisOutputError(
        "inspect_artifact",
        `The selected directory cannot be inspected: ${path}`,
        { cause: admitted.cause },
      ),
    );
  if (!admitted.value.isDirectory())
    return err(
      new AnalysisOutputError(
        "inspect_artifact",
        `The directory inspection route requires a directory: ${path}`,
      ),
    );
  // The CLI strips fields whose contract defaults were applied, so an
  // omitted caller value arrives as an explicit `undefined` key that is not
  // a JSON value; only owned fields stay in the recorded parameters.
  const parameters = {
    ...(input.integrity_policy === undefined
      ? {}
      : { integrity_policy: input.integrity_policy }),
    ...(input.artifact_limits === undefined
      ? {}
      : { artifact_limits: input.artifact_limits }),
  };
  const resourceScope = new ArtifactResourceScope();
  let inventory;
  try {
    const resolved = await resolveArtifactSourcePath(path);
    const snapshot = await scanCanonicalArtifactInventoryInScope(
      resolved,
      {
        resourceScope,
        integrity: input.integrity_policy,
        ...(input.artifact_limits === undefined
          ? {}
          : {
              readerLimits: resolveArtifactReaderLimits(input.artifact_limits),
            }),
        ...(signal === undefined ? {} : { signal }),
      },
      undefined,
      absoluteCallerPath(resolved),
    );
    inventory = freezeJsonSnapshot(
      artifactInventoryResultSchema.parse({
        ...snapshot,
        ...(input.artifact_limits === undefined
          ? {}
          : {
              effective_limits: resolveArtifactReaderLimits(
                input.artifact_limits,
              ),
            }),
      }),
    );
  } catch (cause: unknown) {
    return classifyDirectoryFailure(path, cause, signal);
  }
  try {
    await resourceScope.close();
  } catch (cause: unknown) {
    // The scan succeeded, but its owned resources survive; the caller sees
    // the cleanup failure rather than an invented success.
    return classifyDirectoryFailure(path, cause, signal);
  }
  // The freshly parsed inventory is exclusively owned here. Sealing it lets
  // the nested Evidence share it instead of cloning and re-digesting it.
  const subject = {
    path,
    sha256: inventory.manifest.root_sha256,
    format: inventory.manifest.root_format,
  };
  const inventoryEvidence = createEvidence(subject, ARTIFACT_GRAPH_PROVIDER, {
    operation: "inventory_artifact",
    parameters,
    result: inventory,
    rawResult: null,
    limitations: inventory.limitations,
    locations: [],
  });
  const result = freezeJsonSnapshot(
    createArtifactInspection(inventoryEvidence),
  );
  const observation: AnalysisObservation = {
    result,
    rawResult: null,
    provider: ARTIFACT_GRAPH_PROVIDER,
    limitations: result.limitations,
    locations: [],
    sourceEvidence: artifactInspectionSources(result),
    subject,
  };
  return ok(
    createAnalysisExecutionEvidence(
      "inspect_artifact",
      parameters,
      observation,
      "observed",
    ),
  );
};

/** Map a scan or cleanup failure to its typed analysis error through the
 * shared provider classifier; cancellation stays its own. Returns the failure
 * Result so a successful scan path never falls through here. */
const classifyDirectoryFailure = (
  path: string,
  cause: unknown,
  signal: AbortSignal | undefined,
): Result<never, AnalysisError> => {
  if (signal?.aborted === true)
    return err(cancelledBy("inspect_artifact", signal));
  return err(
    classifyProviderFailure(cause, {
      providerId: ARTIFACT_GRAPH_PROVIDER.id,
      operation: "inspect_artifact",
      diagnostics: { path },
      unclassified: (uncategorised, details) =>
        new AnalysisOutputError(
          "inspect_artifact",
          `The directory inventory failed for ${path}`,
          { ...details, cause: uncategorised },
        ),
    }),
  );
};
