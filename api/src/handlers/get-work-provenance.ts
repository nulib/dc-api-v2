import { dcApiEndpoint } from "../environment.ts";
import { getWork } from "../api/opensearch.ts";
import { negotiate } from "../api/response/negotiate.ts";
import { workTransform as provenanceResponse } from "../api/response/provenance/iiif.ts";
import type { Context } from "hono";
import type { AppEnv } from "../types.ts";

export const handler = async (c: Context<AppEnv>): Promise<Response> => {
  const id = c.req.param("id")!;
  const userToken = c.get("userToken");

  const allowPrivate =
    userToken.isSuperUser() ||
    userToken.isReadingRoom() ||
    userToken.hasEntitlement(id);
  const allowUnpublished =
    userToken.isSuperUser() || userToken.hasEntitlement(id);

  // The work's own representations, which check access themselves.
  const toWork = (as: string) => () =>
    new Response(null, {
      status: 303,
      headers: { location: `${dcApiEndpoint()}/works/${id}?as=${as}` },
    });

  return negotiate(
    c,
    {
      iiif: async () =>
        provenanceResponse(
          await getWork(id, { allowPrivate, allowUnpublished }),
        ),
      // Only a request that names one by `as` is sent on to them, so that
      // `Accept: application/json` alone still gets the description rather
      // than PREMIS.
      ...(c.req.query("as")
        ? {
            c2pa: toWork("c2pa"),
            premisxml: toWork("premis"),
            premisjson: toWork("premis"),
          }
        : {}),
    },
    { preferred: "iiif" },
  );
};
