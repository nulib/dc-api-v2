import { dcApiEndpoint } from "../../../environment.ts";

// The ProvenanceService is how IIIF finds a resource's provenance: a Manifest
// names its work's service, a painting annotation body its file set's, and the
// service description (`/provenance?as=iiif`) annotates that resource with a
// choice of provenance records, of which C2PA Content Credentials are the one
// we offer today.

const PRESENTATION_CONTEXT = "http://iiif.io/api/presentation/3/context.json";
export const ANNOTATION_CONTEXT = "http://www.w3.org/ns/anno.jsonld";

// Like the rest of the API, the profile and context are served by, and name,
// the environment they come from.
export function provenanceProfile(): string {
  return `${dcApiEndpoint()}/spec/provenance/0`;
}

export function provenanceContext(): string {
  return `${dcApiEndpoint()}/context/provenance.json`;
}

// The `@context` of a IIIF document that carries the service. Presentation 3
// requires its own context to come last.
export function presentationContexts(): string[] {
  return [provenanceContext(), PRESENTATION_CONTEXT];
}

export type ProvenanceModel = "works" | "file-sets";

export function provenanceUrl(
  model: ProvenanceModel,
  id: string,
  as = "iiif",
): string {
  return `${dcApiEndpoint()}/${model}/${id}/provenance?as=${as}`;
}

/** The entry a Manifest or painting annotation body carries in `service`. */
export function provenanceService(
  model: ProvenanceModel,
  id: string,
): Record<string, unknown> {
  return {
    id: provenanceUrl(model, id),
    type: "ProvenanceService",
    // Names the profile until a IIIF specification defines the service.
    profile: provenanceProfile(),
  };
}

/**
 * The public URL of the sidecar C2PA Manifest Store for a file set's source
 * file.
 *
 * Meadow is to sign source files at ingest and index each sidecar's public
 * URL on the file set (and on the work's `file_sets`), as it does `webvtt`.
 * Until it does, this is null for every file set.
 */
export function fileSetManifestUrl(fileSet: {
  c2pa_manifest?: string | null;
}): string | null {
  return fileSet.c2pa_manifest || null;
}

// PLACEHOLDER, to remove before merging: every file set is treated as having a
// sidecar, so the file-set descriptions and body services show their shape
// before Meadow publishes any. Its `?as=c2pa` is still a 404 until then.
const PLACEHOLDER_SOURCE_CREDENTIALS = true;

/** Whether a file set's source file has Content Credentials to offer. */
export function hasSourceCredentials(fileSet: {
  c2pa_manifest?: string | null;
}): boolean {
  return PLACEHOLDER_SOURCE_CREDENTIALS || fileSetManifestUrl(fileSet) !== null;
}

/** A painting body's provenance service, if its file set has credentials. */
export function fileSetProvenanceService(fileSet: {
  id: string;
  c2pa_manifest?: string | null;
}): Record<string, unknown> | null {
  return hasSourceCredentials(fileSet)
    ? provenanceService("file-sets", fileSet.id)
    : null;
}
