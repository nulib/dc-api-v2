import { dcApiEndpoint } from "../../../environment.ts";
import { signingConfigured } from "../../c2pa.ts";
import { transformError } from "../error.ts";
import { bodyId, bodyType } from "../iiif/canvas.ts";
import { ContentTypes } from "../content-types.ts";
import { workLink } from "./c2pa.ts";
import {
  ANNOTATION_CONTEXT,
  hasSourceCredentials,
  provenanceContext,
  provenanceProfile,
  provenanceUrl,
  type ProvenanceModel,
} from "./service.ts";
import type { OpenSearchGetResponse } from "../../opensearch-types.ts";
import type { FileSetSource } from "../iiif/types.ts";
import type { ProvenanceWorkSource } from "./types.ts";

const C2PA_PROFILE = "https://c2pa.org/specifications/specifications/2.4/";

type Description = Record<string, unknown>;

/**
 * The ProvenanceService description of a work, for clients that found the
 * service in its IIIF Manifest.
 *
 * It annotates the Manifest with the work's C2PA Manifest Store, the one
 * `?as=c2pa` signs. That store is bound to the work's metadata record rather
 * than to the Manifest's own bytes.
 */
export async function workTransform(response: {
  status: number;
  body: string;
}): Promise<Response> {
  if (response.status !== 200) return transformError(response);

  const source = documentSource<ProvenanceWorkSource>(response);

  return descriptionResponse(
    description(
      "works",
      source.id,
      { id: `${dcApiEndpoint()}/works/${source.id}?as=iiif`, type: "Manifest" },
      [
        {
          id: `${workLink(source)}?as=c2pa`,
          type: "Dataset",
          // Without credentials, `?as=c2pa` is the unsigned definition.
          format: signingConfigured()
            ? ContentTypes.C2PA_MANIFEST
            : "application/json",
          profile: C2PA_PROFILE,
          label: { en: ["Content Credentials for the metadata record"] },
        },
      ],
    ),
    source.modified_date,
  );
}

/**
 * The ProvenanceService description of a file set's media, for clients that
 * found the service on a painting annotation body.
 *
 * It annotates that body with Meadow's sidecar for the source file, which the
 * credentials of any signed derivative chain back to.
 */
export async function fileSetTransform(response: {
  status: number;
  body: string;
}): Promise<Response> {
  if (response.status !== 200) return transformError(response);

  const fileSet = documentSource<FileSetSource>(response);

  return descriptionResponse(
    description(
      "file-sets",
      fileSet.id,
      { id: bodyId(fileSet), type: bodyType(fileSet) },
      hasSourceCredentials(fileSet)
        ? [
            {
              id: provenanceUrl("file-sets", fileSet.id, "c2pa"),
              type: "Dataset",
              format: ContentTypes.C2PA_MANIFEST,
              profile: C2PA_PROFILE,
              label: { en: ["Content Credentials for the source file"] },
            },
          ]
        : [],
    ),
    fileSet.modified_date,
  );
}

function documentSource<T>(response: { body: string }): T {
  return (JSON.parse(response.body) as OpenSearchGetResponse<T>)._source!;
}

// The provenance is a W3C annotation of the target whose body is a Choice: the
// provenance records a client may pick from, each in its own format.
function description(
  model: ProvenanceModel,
  id: string,
  target: Description,
  records: Description[],
): Description {
  const serviceId = provenanceUrl(model, id);
  return {
    "@context": [ANNOTATION_CONTEXT, provenanceContext()],
    id: serviceId,
    type: "ProvenanceService",
    profile: provenanceProfile(),
    provenance: {
      id: `${serviceId}#annotation`,
      type: "Annotation",
      body: { type: "Choice", items: records },
      target,
    },
  };
}

// The description changes only when the record does.
function descriptionResponse(
  description: Description,
  modified?: string | null,
): Response {
  const headers: Record<string, string> = {
    "content-type": "application/ld+json",
  };
  const lastModified = modified ? new Date(modified) : null;
  if (lastModified && !isNaN(lastModified.getTime())) {
    headers["last-modified"] = lastModified.toUTCString();
  }
  return new Response(JSON.stringify(description), { status: 200, headers });
}
