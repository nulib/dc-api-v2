import { GetObjectCommand, NoSuchKey, S3Client } from "@aws-sdk/client-s3";
import { ContentTypes } from "../content-types.ts";
import { transformError } from "../error.ts";

// Meadow signs a file set's preservation file at ingest and stores its Content
// Credentials beside it, in the preservation bucket, as a C2PA sidecar, with a
// crJSON description of the sidecar beside that. The index records only that
// a sidecar exists (`c2pa_manifest`); this API reads both from the bucket and
// serves them.

let client: S3Client | undefined;

/**
 * The forms a file set's Content Credentials are served in: `c2pa`, the
 * sidecar itself, a detached Manifest Store; or `crjson`, Meadow's description
 * of it, which also reports what validating it against the preservation file
 * found, for clients that display credentials without a C2PA library.
 */
export type SidecarFormat = "c2pa" | "crjson";

/** The preservation bucket, where this environment can read sidecars. */
export function preservationBucket(): string | undefined {
  return process.env["PRESERVATION_BUCKET"] || undefined;
}

/**
 * The key of a file set's sidecar: its preservation file's key, a four-level
 * pairtree of the file set id followed by the id (Meadow's
 * `Pairtree.preservation_path`), plus `.c2pa`. Its crJSON description adds
 * `.json` to that.
 */
export function sidecarKey(
  fileSetId: string,
  format: SidecarFormat = "c2pa",
): string {
  const pairs = fileSetId.slice(0, 8).toLowerCase().match(/../g) ?? [];
  const key = [...pairs, `${fileSetId}.c2pa`].join("/");
  return format === "crjson" ? `${key}.json` : key;
}

/** A file set's source file's Content Credentials, in the form asked for. */
export async function sidecarResponse(
  fileSetId: string,
  format: SidecarFormat,
): Promise<Response> {
  const Bucket = preservationBucket();
  if (!Bucket) return transformError({ status: 404 });

  try {
    client ??= new S3Client({});
    const { Body } = await client.send(
      new GetObjectCommand({ Bucket, Key: sidecarKey(fileSetId, format) }),
    );
    return new Response(new Uint8Array(await Body!.transformToByteArray()), {
      status: 200,
      headers:
        format === "c2pa"
          ? {
              "content-type": ContentTypes.C2PA_MANIFEST,
              // Browsers save the response; give it the name a validator
              // looks for.
              "content-disposition": `attachment; filename="${fileSetId}.c2pa"`,
            }
          : { "content-type": ContentTypes.CRJSON },
    });
  } catch (err) {
    // The index can lag behind the bucket: Meadow deletes a sidecar when its
    // file is replaced, before the file set is reindexed. Where Meadow could
    // sign a file but not describe the sidecar, there's no crJSON at all.
    if (err instanceof NoSuchKey) return transformError({ status: 404 });
    throw err;
  }
}
