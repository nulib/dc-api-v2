import { getFileSet, getWork } from "../api/opensearch.ts";
import { transformError } from "../api/response/error.ts";
import { negotiate } from "../api/response/negotiate.ts";
import { fileSetTransform as provenanceResponse } from "../api/response/provenance/iiif.ts";
import { transform as premisResponse } from "../api/response/provenance/premis.ts";
import { hasSourceCredentials } from "../api/response/provenance/service.ts";
import {
  sidecarResponse,
  type SidecarFormat,
} from "../api/response/provenance/sidecar.ts";
import { ContentTypes } from "../api/response/content-types.ts";
import { authorizeDocument } from "./authorize-document.ts";
import type { Context } from "hono";
import type { AppEnv } from "../types.ts";
import type { OpenSearchGetResponse } from "../api/opensearch-types.ts";
import type { FileSetSource } from "../api/response/iiif/types.ts";

type SearchResponse = { status: number; body: string };
type Access = { allowPrivate: boolean; allowUnpublished: boolean };
type Handlers = Parameters<typeof negotiate>[1];

// With `as=c2pa`, `format` picks the form of the Content Credentials outright,
// for a client that can't set `Accept` (a link, say).
const SIDECAR_FORMATS = new Map<string, SidecarFormat>([
  ["json", "crjson"],
  ["binary", "c2pa"],
]);

export const handler = async (c: Context<AppEnv>): Promise<Response> => {
  const id = c.req.param("id")!;
  const as = c.req.query("as");
  const format = c.req.query("format");
  if (as === "c2pa" && format !== undefined && !SIDECAR_FORMATS.has(format)) {
    return badFormat();
  }

  const userToken = c.get("userToken");
  const access = {
    allowPrivate: userToken.isSuperUser() || userToken.isReadingRoom(),
    allowUnpublished: userToken.isSuperUser(),
  };
  const esResponse = await getFileSet(id, access);

  return negotiate(
    c,
    {
      iiif: () => provenanceResponse(esResponse),
      // As for a work, only a request that names one by `as` gets the others.
      ...(as
        ? {
            ...sidecars(c, esResponse, format),
            premisxml: () => premis(esResponse, "xml", access),
            premisjson: () => premis(esResponse, "json", access),
          }
        : {}),
    },
    { preferred: "iiif" },
  );
};

// `as=c2pa` offers both forms, crJSON first, so `Accept` chooses between them
// and anything but `application/c2pa` gets crJSON. `format` offers just one,
// leaving `Accept` nothing to choose.
function sidecars(
  c: Context<AppEnv>,
  esResponse: SearchResponse,
  format: string | undefined,
): Handlers {
  const chosen = format === undefined ? undefined : SIDECAR_FORMATS.get(format);
  const offered: SidecarFormat[] = chosen ? [chosen] : ["crjson", "c2pa"];
  return Object.fromEntries(
    offered.map((form) => [form, () => sidecar(c, esResponse, form)]),
  );
}

// Meadow's sidecar for the source file, or its description, where it has made
// one.
async function sidecar(
  c: Context<AppEnv>,
  esResponse: SearchResponse,
  format: SidecarFormat,
): Promise<Response> {
  if (esResponse.status !== 200) return transformError(esResponse);
  const fileSet = fileSetSource(esResponse);
  if (!hasSourceCredentials(fileSet)) return transformError({ status: 404 });

  // The sidecar carries a 1024px thumbnail of the image, so it goes only to
  // those who may see the image itself: for an Institution file set, a
  // Northwestern login. Its crJSON description leaves the thumbnail out, but
  // goes to the same people.
  const { status } = authorizeDocument(c, esResponse);
  if (status !== 204) return transformError({ status });

  return sidecarResponse(fileSet.id, format);
}

function badFormat(): Response {
  return new Response(
    JSON.stringify({
      status: 400,
      error: "Bad Request",
      message: "format must be json or binary",
    }),
    { status: 400, headers: { "content-type": ContentTypes.JSON } },
  );
}

// A file set's PREMIS is its share of the work's.
async function premis(
  esResponse: SearchResponse,
  format: "xml" | "json",
  access: Access,
): Promise<Response> {
  if (esResponse.status !== 200) return transformError(esResponse);
  const fileSet = fileSetSource(esResponse);
  const workResponse = await getWork(fileSet.work_id!, access);
  return premisResponse(workResponse, { format, fileSet });
}

function fileSetSource(esResponse: SearchResponse): FileSetSource {
  return (JSON.parse(esResponse.body) as OpenSearchGetResponse<FileSetSource>)
    ._source!;
}
