import { dcApiEndpoint } from "../../../environment.ts";
import { preservationBucket } from "./sidecar.ts";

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
 * Whether a file set's source file has Content Credentials to offer: Meadow
 * has indexed a sidecar for it, and this environment can read the bucket it
 * is in.
 */
export function hasSourceCredentials(fileSet: {
  c2pa_manifest?: boolean | null;
}): boolean {
  return fileSet.c2pa_manifest === true && !!preservationBucket();
}

/** A painting body's provenance service, if its file set has credentials. */
export function fileSetProvenanceService(fileSet: {
  id: string;
  c2pa_manifest?: boolean | null;
}): Record<string, unknown> | null {
  return hasSourceCredentials(fileSet)
    ? provenanceService("file-sets", fileSet.id)
    : null;
}
