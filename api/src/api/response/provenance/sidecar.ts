import { GetObjectCommand, NoSuchKey, S3Client } from "@aws-sdk/client-s3";
import { ContentTypes } from "../content-types.ts";
import { transformError } from "../error.ts";

// Meadow signs a file set's preservation file at ingest and stores its Content
// Credentials beside it, in the preservation bucket, as a C2PA sidecar. The
// index records only that one exists (`c2pa_manifest`); this API reads it from
// the bucket and serves it.

let client: S3Client | undefined;

/** The preservation bucket, where this environment can read sidecars. */
export function preservationBucket(): string | undefined {
  return process.env["PRESERVATION_BUCKET"] || undefined;
}

/**
 * The key of a file set's sidecar: its preservation file's key, a four-level
 * pairtree of the file set id followed by the id (Meadow's
 * `Pairtree.preservation_path`), plus `.c2pa`.
 */
export function sidecarKey(fileSetId: string): string {
  const pairs = fileSetId.slice(0, 8).toLowerCase().match(/../g) ?? [];
  return [...pairs, `${fileSetId}.c2pa`].join("/");
}

/** The sidecar of a file set's source file, as a detached Manifest Store. */
export async function sidecarResponse(fileSetId: string): Promise<Response> {
  const Bucket = preservationBucket();
  if (!Bucket) return transformError({ status: 404 });

  try {
    client ??= new S3Client({});
    const { Body } = await client.send(
      new GetObjectCommand({ Bucket, Key: sidecarKey(fileSetId) }),
    );
    return new Response(new Uint8Array(await Body!.transformToByteArray()), {
      status: 200,
      headers: {
        "content-type": ContentTypes.C2PA_MANIFEST,
        // Browsers save the response; give it the name a validator looks for.
        "content-disposition": `attachment; filename="${fileSetId}.c2pa"`,
      },
    });
  } catch (err) {
    // The index can lag behind the bucket: Meadow deletes a sidecar when its
    // file is replaced, before the file set is reindexed.
    if (err instanceof NoSuchKey) return transformError({ status: 404 });
    throw err;
  }
}
