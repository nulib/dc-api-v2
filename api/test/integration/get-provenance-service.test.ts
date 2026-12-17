import {
  describe,
  it,
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
  expect,
} from "bun:test";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { mockClient } from "aws-sdk-client-mock";
import { GetObjectCommand, NoSuchKey, S3Client } from "@aws-sdk/client-s3";
import { Validator, type Schema } from "jsonschema";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiToken } from "../../src/api/api-token.ts";
import {
  buildRequest,
  sendRequest,
  setupEnv,
  teardownEnv,
  testFixture,
} from "../test-helpers/index.ts";

const INDEX = "https://index.test.library.northwestern.edu";
const WORK_URL = `${INDEX}/dc-v2-work/_doc/1234`;
const FILE_SET_URL = `${INDEX}/dc-v2-file-set/_doc/1234`;
const API = "https://thisisafakeapiurl";
const PROFILE = `${API}/spec/provenance/0`;
const CONTEXT = [
  "http://www.w3.org/ns/anno.jsonld",
  `${API}/context/provenance.json`,
];
const C2PA_PROFILE = "https://c2pa.org/specifications/specifications/2.4/";
const PREMIS_XSD = new URL("../fixtures/premis/premis.xsd", import.meta.url)
  .pathname;

const PRESERVATION_BUCKET = "preservation.test";
// Meadow's preservation key for file set 1234, plus `.c2pa`.
const SIDECAR_KEY = "12/34/1234.c2pa";
const SIDECAR_BYTES = new Uint8Array([0x63, 0x32, 0x70, 0x61]);
// Meadow's crJSON description of that sidecar, beside it.
const CRJSON_KEY = `${SIDECAR_KEY}.json`;
const CRJSON = {
  "@context": { "@vocab": "https://c2pa.org/crjson" },
  manifests: [{ label: "urn:c2pa:1234" }],
};
const ANNOTATION_ID = "36a47020-5410-4dda-a7ca-967fe3885bcd";

const signingEnv = {
  C2PA_CERTIFICATE: testFixture("c2pa/test-chain.pem"),
  C2PA_KEY: testFixture("c2pa/test-key.pem"),
};

// A work whose provenance export covers one of its file sets, that file set's
// transcription, and something else entirely.
function workFixture(): Record<string, unknown> {
  const doc = JSON.parse(testFixture("mocks/work-1234.json"));
  doc._source.file_sets.push({
    id: "1234",
    role: "Access",
    mime_type: "image/tiff",
  });
  doc._source.ai_provenance_exports = {
    premis: {
      premis_version: "3.0",
      scope: { work_id: "1234" },
      objects: [
        {
          identifier: { type: "Meadow Work", value: "1234" },
          category: "intellectual_entity",
        },
        {
          identifier: { type: "Meadow FileSet", value: "1234" },
          category: "file",
          file_set_id: "1234",
        },
        {
          identifier: {
            type: "Meadow FileSetAnnotation",
            value: ANNOTATION_ID,
          },
          category: "representation",
          target_id: ANNOTATION_ID,
        },
      ],
      events: [
        event("work-event", "activity-work", {
          type: "Meadow Work",
          value: "1234",
        }),
        event("transcription-event", "activity-transcription", {
          type: "Meadow FileSetAnnotation",
          value: ANNOTATION_ID,
        }),
      ],
      agents: [
        {
          identifier: { type: "model", value: "test-model" },
          type: "model",
          name: "test-model",
        },
      ],
      rights: [
        { basis: "policy", activity_id: "activity-work" },
        { basis: "policy", activity_id: "activity-transcription" },
      ],
    },
  };
  return doc;
}

function event(
  id: string,
  activityId: string,
  target: { type: string; value: string },
): Record<string, unknown> {
  return {
    identifier: { type: "Meadow AI activity event", value: id },
    type: "metadata generation",
    date_time: "2026-09-01T12:00:00.000000Z",
    outcome: "success",
    activity_id: activityId,
    target,
    linking_agents: [],
  };
}

function fileSetFixture(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const doc = JSON.parse(testFixture("mocks/fileset-image-canvas-1234.json"));
  Object.assign(doc._source, {
    work_id: "1234",
    modified_date: "2026-10-01T12:00:00.000000Z",
    annotations: [{ id: ANNOTATION_ID, type: "transcription", content: "x" }],
    ...overrides,
  });
  return doc;
}

const credentialed = { c2pa_manifest: true };

// `query` is the `as` value, or the whole query string's parameters.
async function get(
  path: string,
  query?: string | Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return await sendRequest(
    buildRequest("GET", path, {
      pathParams: { id: 1234 },
      queryParams: typeof query === "string" ? { as: query } : (query ?? {}),
      headers,
    }),
  );
}

async function validateDescription(response: Response) {
  const schemaResponse = await get("/spec/provenance/0");
  const schema = (await schemaResponse.json()) as Schema;
  const description = await response.json();
  const result = new Validator().validate(description, schema);
  expect(result.errors.map(String)).toEqual([]);
  return description;
}

function validatePremis(xml: string): { valid: boolean; report: string } {
  const file = join(mkdtempSync(join(tmpdir(), "premis-")), "file-set.xml");
  writeFileSync(file, xml);
  const result = Bun.spawnSync([
    "xmllint",
    "--noout",
    "--nonet",
    "--schema",
    PREMIS_XSD,
    file,
  ]);
  return { valid: result.exitCode === 0, report: result.stderr.toString() };
}

describe("Provenance service", () => {
  const server = setupServer();
  const s3 = mockClient(S3Client);
  const serveObject = (Key: string, bytes: Uint8Array) =>
    s3.on(GetObjectCommand, { Bucket: PRESERVATION_BUCKET, Key }).resolves({
      Body: { transformToByteArray: async () => bytes },
    } as never);
  // The sidecar and its crJSON, as Meadow leaves them.
  const serveSidecar = () => {
    serveObject(SIDECAR_KEY, SIDECAR_BYTES);
    serveObject(CRJSON_KEY, new TextEncoder().encode(JSON.stringify(CRJSON)));
  };
  const serveWork = (doc = workFixture()) =>
    server.use(http.get(WORK_URL, () => HttpResponse.json(doc)));
  const serveFileSet = (doc = fileSetFixture()) =>
    server.use(http.get(FILE_SET_URL, () => HttpResponse.json(doc)));

  beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
  beforeEach(() => setupEnv({ PRESERVATION_BUCKET }));
  afterEach(() => {
    server.resetHandlers();
    s3.reset();
    teardownEnv();
  });
  afterAll(() => server.close());

  describe("GET /works/{id}/provenance", () => {
    it("annotates the Manifest with the work's signed manifest store", async () => {
      setupEnv(signingEnv);
      serveWork();
      const result = await get("/works/{id}/provenance", "iiif");
      expect(result.status).toEqual(200);
      expect(result.headers.get("content-type")).toEqual("application/ld+json");
      expect(result.headers.get("last-modified")).toEqual(
        "Thu, 13 Oct 2022 20:56:31 GMT",
      );

      const record = workFixture()._source as { api_link: string };
      expect(await validateDescription(result)).toEqual({
        "@context": CONTEXT,
        id: `${API}/works/1234/provenance?as=iiif`,
        type: "ProvenanceService",
        profile: PROFILE,
        provenance: {
          id: `${API}/works/1234/provenance?as=iiif#annotation`,
          type: "Annotation",
          body: {
            type: "Choice",
            items: [
              {
                id: `${record.api_link}?as=c2pa`,
                type: "Dataset",
                format: "application/c2pa",
                profile: C2PA_PROFILE,
                label: { en: ["Content Credentials for the metadata record"] },
              },
            ],
          },
          target: { id: `${API}/works/1234?as=iiif`, type: "Manifest" },
        },
      });
    });

    it("is the default representation", async () => {
      serveWork();
      const result = await get("/works/{id}/provenance");
      expect(result.status).toEqual(200);
      expect((await result.json()).type).toEqual("ProvenanceService");
    });

    it("offers the unsigned definition where signing isn't configured", async () => {
      serveWork();
      const description = await validateDescription(
        await get("/works/{id}/provenance"),
      );
      expect(description.provenance.body.items[0].format).toEqual(
        "application/json",
      );
    });

    it("404s a work the caller can't see", async () => {
      server.use(
        http.get(WORK_URL, () =>
          HttpResponse.json(
            JSON.parse(testFixture("mocks/missing-work-1234.json")),
          ),
        ),
      );
      const result = await get("/works/{id}/provenance");
      expect(result.status).toEqual(404);
    });

    it.each(["c2pa", "premis"])("redirects as=%s to the work", async (as) => {
      const result = await get("/works/{id}/provenance", as);
      expect(result.status).toEqual(303);
      expect(result.headers.get("location")).toEqual(
        `${API}/works/1234?as=${as}`,
      );
    });

    it("keeps the description for a client that asks for JSON", async () => {
      serveWork();
      const result = await get("/works/{id}/provenance", undefined, {
        accept: "application/json",
      });
      expect(result.status).toEqual(200);
      expect((await result.json()).type).toEqual("ProvenanceService");
      expect(result.headers.get("vary")).toContain("Accept");
    });

    it("rejects a format it doesn't offer", async () => {
      const result = await get("/works/{id}/provenance", "opensearch");
      expect(result.status).toEqual(406);
    });
  });

  describe("GET /file-sets/{id}/provenance", () => {
    it("annotates the painting body with its source file's store", async () => {
      serveFileSet(fileSetFixture(credentialed));
      const result = await get("/file-sets/{id}/provenance", "iiif");
      expect(result.status).toEqual(200);
      expect(result.headers.get("last-modified")).toEqual(
        "Thu, 01 Oct 2026 12:00:00 GMT",
      );

      expect(await validateDescription(result)).toEqual({
        "@context": CONTEXT,
        id: `${API}/file-sets/1234/provenance?as=iiif`,
        type: "ProvenanceService",
        profile: PROFILE,
        provenance: {
          id: `${API}/file-sets/1234/provenance?as=iiif#annotation`,
          type: "Annotation",
          body: {
            type: "Choice",
            items: [
              {
                id: `${API}/file-sets/1234/provenance?as=c2pa`,
                type: "Dataset",
                format: "application/json",
                profile: C2PA_PROFILE,
                label: {
                  en: ["Content Credentials for the source file (crJSON)"],
                },
              },
            ],
          },
          target: {
            id: "https://index.test.library.northwestern.edu/iiif/3/1234/full/^600,/0/default.jpg",
            type: "Image",
          },
        },
      });
    });

    it("offers nothing for a file set Meadow hasn't signed", async () => {
      serveFileSet();
      const description = await validateDescription(
        await get("/file-sets/{id}/provenance"),
      );
      expect(description.provenance.body.items).toEqual([]);
    });

    it("offers nothing where the preservation bucket isn't configured", async () => {
      setupEnv({ PRESERVATION_BUCKET: "" });
      serveFileSet(fileSetFixture(credentialed));
      const description = await validateDescription(
        await get("/file-sets/{id}/provenance"),
      );
      expect(description.provenance.body.items).toEqual([]);
    });

    it("serves as=c2pa as the sidecar's crJSON", async () => {
      serveFileSet(fileSetFixture(credentialed));
      serveSidecar();
      const result = await get("/file-sets/{id}/provenance", "c2pa");
      expect(result.status).toEqual(200);
      expect(result).toHaveResponseFormat("crjson");
      expect(result.headers.get("content-disposition")).toBeNull();
      expect(result.headers.get("vary")).toContain("Accept");
      expect(await result.json()).toEqual(CRJSON);
    });

    it("serves the sidecar itself, beside the preservation file, with format=binary", async () => {
      serveFileSet(fileSetFixture(credentialed));
      serveSidecar();
      const result = await get("/file-sets/{id}/provenance", {
        as: "c2pa",
        format: "binary",
      });
      expect(result.status).toEqual(200);
      expect(result.headers.get("content-type")).toEqual("application/c2pa");
      expect(result.headers.get("content-disposition")).toEqual(
        'attachment; filename="1234.c2pa"',
      );
      expect(new Uint8Array(await result.arrayBuffer())).toEqual(SIDECAR_BYTES);
    });

    it.each([
      ["application/c2pa", "c2pa"],
      ["application/json;q=0.5, application/c2pa", "c2pa"],
      ["application/json", "crjson"],
      ["application/c2pa;q=0.5, application/json", "crjson"],
      ["*/*", "crjson"],
      ["text/csv", "crjson"],
    ] as const)("serves Accept: %s as %s", async (accept, format) => {
      serveFileSet(fileSetFixture(credentialed));
      serveSidecar();
      const result = await get("/file-sets/{id}/provenance", "c2pa", {
        accept,
      });
      expect(result.status).toEqual(200);
      expect(result).toHaveResponseFormat(format);
    });

    it.each([
      ["json", "application/c2pa", "crjson"],
      ["binary", "application/json", "c2pa"],
    ] as const)(
      "lets format=%s override Accept: %s",
      async (format, accept, served) => {
        serveFileSet(fileSetFixture(credentialed));
        serveSidecar();
        const result = await get(
          "/file-sets/{id}/provenance",
          { as: "c2pa", format },
          { accept },
        );
        expect(result).toHaveResponseFormat(served);
      },
    );

    it("400s a format it doesn't know, before looking anything up", async () => {
      const result = await get("/file-sets/{id}/provenance", {
        as: "c2pa",
        format: "raw",
      });
      expect(result.status).toEqual(400);
      expect((await result.json()).message).toEqual(
        "format must be json or binary",
      );
      expect(s3.calls()).toHaveLength(0);
    });

    it("ignores format where as isn't c2pa", async () => {
      serveFileSet();
      const result = await get("/file-sets/{id}/provenance", {
        as: "iiif",
        format: "raw",
      });
      expect(result.status).toEqual(200);
    });

    it.each(["json", "binary"])(
      "404s format=%s for a file set without credentials",
      async (format) => {
        serveFileSet();
        const result = await get("/file-sets/{id}/provenance", {
          as: "c2pa",
          format,
        });
        expect(result.status).toEqual(404);
        expect(s3.calls()).toHaveLength(0);
      },
    );

    it("404s as=c2pa where the sidecar is gone from the bucket", async () => {
      serveFileSet(fileSetFixture(credentialed));
      s3.on(GetObjectCommand).rejects(
        new NoSuchKey({ message: "NoSuchKey", $metadata: {} }),
      );
      const result = await get("/file-sets/{id}/provenance", "c2pa");
      expect(result.status).toEqual(404);
    });

    it("404s the crJSON, but not the sidecar, where Meadow couldn't describe it", async () => {
      serveFileSet(fileSetFixture(credentialed));
      serveObject(SIDECAR_KEY, SIDECAR_BYTES);
      s3.on(GetObjectCommand, { Key: CRJSON_KEY }).rejects(
        new NoSuchKey({ message: "NoSuchKey", $metadata: {} }),
      );
      const json = await get("/file-sets/{id}/provenance", "c2pa");
      expect(json.status).toEqual(404);
      const binary = await get("/file-sets/{id}/provenance", {
        as: "c2pa",
        format: "binary",
      });
      expect(binary.status).toEqual(200);
    });

    describe("for an Institution file set", () => {
      const institutional = () =>
        serveFileSet(
          fileSetFixture({ ...credentialed, visibility: "Institution" }),
        );

      it("still offers the credentials in the description", async () => {
        institutional();
        const description = await validateDescription(
          await get("/file-sets/{id}/provenance"),
        );
        expect(description.provenance.body.items).toHaveLength(1);
      });

      it.each(["json", "binary"])(
        "withholds format=%s from an anonymous user",
        async (format) => {
          institutional();
          serveSidecar();
          const result = await get("/file-sets/{id}/provenance", {
            as: "c2pa",
            format,
          });
          expect(result.status).toEqual(403);
          expect(s3.calls()).toHaveLength(0);
        },
      );

      it("serves the sidecar to a Northwestern login", async () => {
        institutional();
        serveSidecar();
        const token = await new ApiToken()
          .user({ sub: "abc123" })
          .provider("nusso")
          .sign();
        const result = await get("/file-sets/{id}/provenance", "c2pa", {
          cookie: `dcapiTEST=${token}`,
        });
        expect(result.status).toEqual(200);
      });
    });

    it("404s a file set the caller can't see", async () => {
      server.use(
        http.get(FILE_SET_URL, () =>
          HttpResponse.json(
            JSON.parse(testFixture("mocks/missing-fileset-1234.json")),
          ),
        ),
      );
      for (const as of ["iiif", "c2pa", "premis"]) {
        const result = await get("/file-sets/{id}/provenance", as);
        expect(result.status).toEqual(404);
      }
    });

    it("scopes PREMIS to the file set and its annotations", async () => {
      serveFileSet();
      serveWork();
      const result = await get("/file-sets/{id}/provenance", "premis", {
        accept: "application/json",
      });
      expect(result.status).toEqual(200);

      const { data } = await result.json();
      expect(data.scope).toEqual({ work_id: "1234", file_set_id: "1234" });
      expect(
        data.objects.map(
          ({ identifier }: { identifier: unknown }) => identifier,
        ),
      ).toEqual([
        { type: "Meadow FileSet", value: "1234" },
        { type: "Meadow FileSetAnnotation", value: ANNOTATION_ID },
      ]);
      expect(
        data.events.map(
          ({ identifier }: { identifier: { value: string } }) =>
            identifier.value,
        ),
      ).toEqual(["transcription-event"]);
      expect(data.rights).toEqual([
        { basis: "policy", activity_id: "activity-transcription" },
      ]);
      expect(data.agents).toHaveLength(1);
    });

    it("returns file-set PREMIS XML that validates against the schema", async () => {
      serveFileSet();
      serveWork();
      const result = await get("/file-sets/{id}/provenance", "premis");
      expect(result.headers.get("content-type") ?? "").toMatch(
        /application\/xml/,
      );
      const { valid, report } = validatePremis(await result.text());
      expect(valid, report).toBe(true);
    });

    it("describes a file set its work's export never mentions", async () => {
      serveFileSet(fileSetFixture({ id: "5678", annotations: null }));
      serveWork();
      const result = await get("/file-sets/{id}/provenance", "premis", {
        accept: "application/json",
      });
      const { data } = await result.json();
      expect(data.objects).toEqual([
        {
          identifier: { type: "Meadow FileSet", value: "5678" },
          category: "file",
          file_set_id: "5678",
        },
      ]);
      expect(data.events).toEqual([]);
      expect(data.rights).toEqual([]);
    });

    it("keeps the description for a client that asks for JSON", async () => {
      serveFileSet();
      const result = await get("/file-sets/{id}/provenance", undefined, {
        accept: "application/json",
      });
      expect(result.status).toEqual(200);
      expect((await result.json()).type).toEqual("ProvenanceService");
    });

    it("rejects a format it doesn't offer", async () => {
      serveFileSet();
      const result = await get("/file-sets/{id}/provenance", "opensearch");
      expect(result.status).toEqual(406);
    });
  });

  describe("profile", () => {
    it("serves the schema at its own $id", async () => {
      const result = await get("/spec/provenance/0");
      expect(result.status).toEqual(200);
      expect(result.headers.get("content-type")).toEqual(
        "application/schema+json",
      );
      const schema = await result.json();
      expect(schema.$id).toEqual(PROFILE);
      expect(schema.properties["@context"].const).toEqual(CONTEXT);
      expect(JSON.stringify(schema)).not.toContain("{api}");
    });

    it("serves the JSON-LD context for the profile's terms", async () => {
      const result = await get("/context/provenance.json");
      expect(result.status).toEqual(200);
      expect(result.headers.get("content-type")).toEqual("application/ld+json");
      const { "@context": context } = await result.json();
      expect(context.nulprov).toEqual(`${PROFILE}#`);
      expect(Object.keys(context)).toEqual(
        expect.arrayContaining(["ProvenanceService", "provenance", "profile"]),
      );
    });
  });
});
