import { getFileSet, getWork } from "../api/opensearch.ts";
import { transformError } from "../api/response/error.ts";
import { negotiate } from "../api/response/negotiate.ts";
import { fileSetTransform as provenanceResponse } from "../api/response/provenance/iiif.ts";
import { transform as premisResponse } from "../api/response/provenance/premis.ts";
import { hasSourceCredentials } from "../api/response/provenance/service.ts";
import { sidecarResponse } from "../api/response/provenance/sidecar.ts";
import { authorizeDocument } from "./authorize-document.ts";
import type { Context } from "hono";
import type { AppEnv } from "../types.ts";
import type { OpenSearchGetResponse } from "../api/opensearch-types.ts";
import type { FileSetSource } from "../api/response/iiif/types.ts";

type SearchResponse = { status: number; body: string };
type Access = { allowPrivate: boolean; allowUnpublished: boolean };

export const handler = async (c: Context<AppEnv>): Promise<Response> => {
  const id = c.req.param("id")!;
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
      ...(c.req.query("as")
        ? {
            c2pa: () => sidecar(c, esResponse),
            premisxml: () => premis(esResponse, "xml", access),
            premisjson: () => premis(esResponse, "json", access),
          }
        : {}),
    },
    { preferred: "iiif" },
  );
};

// Meadow's sidecar for the source file, where it has made one.
async function sidecar(
  c: Context<AppEnv>,
  esResponse: SearchResponse,
): Promise<Response> {
  if (esResponse.status !== 200) return transformError(esResponse);
  const fileSet = fileSetSource(esResponse);
  if (!hasSourceCredentials(fileSet)) return transformError({ status: 404 });

  // The sidecar carries a 1024px thumbnail of the image, so it goes only to
  // those who may see the image itself: for an Institution file set, a
  // Northwestern login.
  const { status } = authorizeDocument(c, esResponse);
  if (status !== 204) return transformError({ status });

  return sidecarResponse(fileSet.id);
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
