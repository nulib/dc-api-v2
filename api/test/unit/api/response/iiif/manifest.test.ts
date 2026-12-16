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
import { transform } from "../../../../../src/api/response/iiif/manifest.ts";
import { buildNavDate } from "../../../../../src/api/response/iiif/presentation-api/nav-date.ts";
import { dcApiEndpoint, dcUrl } from "../../../../../src/environment.ts";
import {
  setupEnv,
  teardownEnv,
  testFixture,
  osUrl,
} from "../../../../test-helpers/index.ts";

const emptyFileSetResponse = JSON.stringify({
  hits: { total: { value: 0 }, hits: [] },
});

const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  setupEnv();
  // Allow any POST to the file-set search endpoint (for transcription lookups)
  server.use(
    http.post(osUrl(/\/_search$/), () =>
      HttpResponse.json(JSON.parse(emptyFileSetResponse)),
    ),
  );
});
afterEach(() => {
  server.resetHandlers();
  teardownEnv();
});
afterAll(() => server.close());

async function setup(fixture = "mocks/work-1234.json") {
  const response = {
    status: 200,
    body: testFixture(fixture),
  };
  const source = JSON.parse(response.body)._source;

  const result = await transform(response);
  expect(result.status).toEqual(200);

  return { source, manifest: await result.json() };
}

function getMetadataValueByLabel(
  metadataArray: Array<{
    label: { none: string[] };
    value: { none: string[] };
  }>,
  targetLabel: string,
): string[] | undefined {
  const foundObj = metadataArray.find(
    (item) => item.label.none[0] === targetLabel,
  );
  return foundObj ? foundObj.value.none : undefined;
}

describe("Image Work as IIIF Manifest response transformer", () => {
  it("transforms an Image work response to minimal Manifest", async () => {
    const { manifest } = await setup();
    expect(manifest.type).toEqual("Manifest");
  });

  it("populates Manifest label", async () => {
    const { source, manifest } = await setup();
    expect(manifest.label.none[0]).toEqual(source.title);
  });

  it("populates Manifest summary", async () => {
    const { source, manifest } = await setup();
    expect(manifest.summary.none[0]).toEqual(source.description[0]);
  });

  it("populates Manifest metadata", async () => {
    const { source, manifest } = await setup();
    expect(
      getMetadataValueByLabel(manifest.metadata, "Alternate Title")![0],
    ).toEqual(source.alternate_title[0]);
    expect(getMetadataValueByLabel(manifest.metadata, "Abstract")).toEqual(
      undefined,
    );
    expect(getMetadataValueByLabel(manifest.metadata, "License")).toEqual([
      source.license.label,
    ]);
  });

  it("populates Manifest requiredStatement", async () => {
    const { source, manifest } = await setup();
    expect(manifest.requiredStatement.label.none[0]).toEqual("Attribution");
    expect(manifest.requiredStatement.value.none[0]).toEqual(
      "Courtesy of Northwestern University Libraries",
    );
    expect(
      manifest.requiredStatement.value.none.includes(source.terms_of_use),
    ).toBe(true);
  });

  it("populates Manifest rights", async () => {
    const { source, manifest } = await setup();
    expect(manifest.rights).toEqual(source.rights_statement.id);
  });

  it("populates Manifest thumbnail", async () => {
    const { source, manifest } = await setup();
    expect(manifest.thumbnail[0].id).toEqual(source.thumbnail);
  });

  it("populates Manifest seeAlso", async () => {
    const { source, manifest } = await setup();
    expect(manifest.seeAlso[0].id).toEqual(source.api_link);
    expect(manifest.seeAlso[0].type).toEqual("Dataset");
    expect(manifest.seeAlso[0].format).toEqual("application/json");
    expect(manifest.seeAlso[0].label.none[0]).toEqual(
      "Northwestern University Libraries Digital Collections API",
    );
  });

  it("populates Manifest homepage", async () => {
    const { source, manifest } = await setup();
    expect(manifest.homepage[0].id).toEqual(`${dcUrl()}/items/${source.id}`);
    expect(manifest.homepage[0].label.none[0]).toEqual(
      "Homepage at Northwestern University Libraries Digital Collections",
    );
  });

  it("populates Manifest navPlace with point features", async () => {
    const { manifest } = await setup();
    expect(manifest.navPlace).toEqual({
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          id: "https://sws.geonames.org/1275004/",
          geometry: {
            type: "Point",
            coordinates: [88.3639, 22.5726],
          },
          properties: {
            label: { en: ["Calcutta"] },
            summary: { en: ["British survey depot"] },
          },
        },
      ],
    });
  });

  it("omits navPlace when source has no navPlace data", async () => {
    const { manifest } = await setup("mocks/work-1234-no-collection.json");
    expect(manifest.navPlace).toEqual(undefined);
  });

  it("populates Manifest navDate from the earliest date created", async () => {
    const { manifest } = await setup();
    expect(manifest.navDate).toEqual("1906-08-01T00:00:00Z");
  });

  it("omits navDate when source has no bounded date created", async () => {
    const { manifest } = await setup("mocks/work-1234-no-collection.json");
    expect(manifest.navDate).toEqual(undefined);
  });

  describe("buildNavDate", () => {
    const work = (date_created_start: unknown) => ({
      date_created_start: date_created_start as string | null | undefined,
    });

    it("appends the time an xsd:dateTime requires", () => {
      expect(buildNavDate(work("1960-01-01"))).toEqual("1960-01-01T00:00:00Z");
    });

    it("accepts BCE and five-digit years", () => {
      expect(buildNavDate(work("-0500-01-01"))).toEqual(
        "-0500-01-01T00:00:00Z",
      );
      expect(buildNavDate(work("10000-01-01"))).toEqual(
        "10000-01-01T00:00:00Z",
      );
    });

    it("returns null for a missing, null, or malformed date", () => {
      expect(buildNavDate(work(undefined))).toBeNull();
      expect(buildNavDate(work(null))).toBeNull();
      expect(buildNavDate(work("1958"))).toBeNull();
      expect(buildNavDate(work("1958-12-31T00:00:00Z"))).toBeNull();
    });
  });

  it("populates Manifest partOf", async () => {
    const { source, manifest } = await setup();
    const partOf = manifest.partOf[0];
    expect(partOf.id).toEqual(
      `${dcApiEndpoint()}/collections/${source.collection.id}?as=iiif`,
    );
    expect(partOf.type).toEqual("Collection");
    expect(
      Array.isArray(partOf.label.none) && partOf.label.none.length > 0,
    ).toBe(true);
    expect(
      Array.isArray(partOf.summary.none) && partOf.summary.none.length > 0,
    ).toBe(true);
  });

  it("populates Manifest logo", async () => {
    const { manifest } = await setup();
    const logo = manifest.logo[0];
    expect(logo.id).toEqual(
      "https://iiif.dc.library.northwestern.edu/iiif/2/00000000-0000-0000-0000-000000000003/full/pct:50/0/default.webp",
    );
  });

  it("populates Manifest provider", async () => {
    const { manifest } = await setup();
    const provider = manifest.provider[0];
    expect(provider.id).toEqual("https://www.library.northwestern.edu/");
    expect(provider.label).toEqual({
      none: ["Northwestern University Libraries"],
    });
    expect(provider.homepage[0].id).toEqual(
      "https://dc.library.northwestern.edu/",
    );
    expect(provider.homepage[0].label).toEqual({
      none: ["Northwestern University Libraries Digital Collections Homepage"],
    });
    expect(provider.logo[0]).toEqual({
      id: "https://iiif.dc.library.northwestern.edu/iiif/2/00000000-0000-0000-0000-000000000003/full/pct:50/0/default.webp",
      type: "Image",
      format: "image/webp",
      height: 139,
      width: 1190,
    });
  });

  it("populates Manifest items (canvases)", async () => {
    const { source, manifest } = await setup();
    expect(manifest.items.length).toEqual(3);
    for (const canvas of manifest.items) {
      expect(canvas.type).toEqual("Canvas");
    }
    expect(manifest.items[0].id).toEqual(
      `${dcApiEndpoint()}/file-sets/${source.file_sets[0].id}?as=iiif`,
    );
    expect(manifest.items[0].items[0].id).toEqual(
      `${manifest.items[0].id}/annotation-page`,
    );
    expect(manifest.items[0].width).toEqual(source.file_sets[0].width);
    expect(manifest.items[0].height).toEqual(source.file_sets[0].height);
    expect(manifest.items[0].label.none[0]).toEqual(source.file_sets[0].label);
    expect(
      String(manifest.items[0].thumbnail[0].id).includes(
        source.file_sets[0].representative_image_url,
      ),
    ).toBe(true);
  });

  it("adds a placeholderCanvas property to Image canvases", async () => {
    const { manifest } = await setup();
    const { placeholderCanvas } = manifest.items[0];
    expect(placeholderCanvas.id).toEqual(`${manifest.items[0].id}/placeholder`);
    expect(placeholderCanvas.type).toEqual("Canvas");
  });

  it("excludes Preservation and Supplemental filesets", async () => {
    const { manifest } = await setup();
    for (const canvas of manifest.items) {
      expect(!String(canvas.id).includes("preservation")).toBe(true);
      expect(!String(canvas.id).includes("supplemental")).toBe(true);
    }
  });

  it("populates Annotation (painting) for Image fileset", async () => {
    const { source, manifest } = await setup();
    const annotation = manifest.items[0].items[0].items[0];
    expect(annotation.type).toEqual("Annotation");
    expect(annotation.motivation).toEqual("painting");
    expect(annotation.target).toEqual(manifest.items[0].id);
    expect(
      String(annotation.body.id).includes(
        source.file_sets[0].representative_image_url,
      ),
    ).toBe(true);
    expect(annotation.body.format).toEqual(source.file_sets[0].mime_type);
    expect(annotation.body.type).toEqual("Image");
    expect(annotation.body.width).toEqual(source.file_sets[0].width);
    expect(annotation.body.height).toEqual(source.file_sets[0].height);
    expect(annotation.body.service[0].id).toEqual(
      source.file_sets[0].representative_image_url,
    );
    expect(annotation.body.service[0].type).toEqual("ImageService3");
    expect(annotation.body.service[0].profile).toEqual(
      "http://iiif.io/api/image/3/level2.json",
    );
  });

  it("includes partOf property only if Work has a Collection", async () => {
    const { manifest } = await setup();
    expect("partOf" in manifest).toBe(true);

    const { manifest: manifest2 } = await setup(
      "mocks/work-1234-no-collection.json",
    );
    expect(!("partOf" in manifest2)).toBe(true);
  });

  it("handles behavior property on Manifest", async () => {
    const { manifest } = await setup();
    expect("behavior" in manifest).toBe(true);
    expect(
      Array.isArray(manifest.behavior) && manifest.behavior.length > 0,
    ).toBe(true);
    expect(manifest.behavior[0]).toEqual("individuals");

    const { manifest: manifest2 } = await setup(
      "mocks/work-1234-no-behavior.json",
    );
    expect(!("behavior" in manifest2)).toBe(true);
  });
});

describe("Image Work with fileset missing width and height as IIIF Manifest response transformer", () => {
  it("sets canvas width and height to a default value", async () => {
    const { manifest } = await setup(
      "mocks/work-1234-no-fileset-width-height.json",
    );
    const { width, height } = manifest.items[0];
    expect(width).toEqual(100);
    expect(height).toEqual(100);
  });

  it("sets canvas annotation body width and height to a default value", async () => {
    const { manifest } = await setup(
      "mocks/work-1234-no-fileset-width-height.json",
    );
    const { width, height } = manifest.items[0].items[0].items[0].body;
    expect(width).toEqual(100);
    expect(height).toEqual(100);
  });

  it("excludes placeholderCanvas property on Image canvases if fileset does not have width OR height", async () => {
    const { manifest } = await setup(
      "mocks/work-1234-no-fileset-width-height.json",
    );
    const { placeholderCanvas } = manifest.items[0];
    expect(placeholderCanvas).toEqual(undefined);
  });
});

describe("Image Work with fileset missing representative_image_url", () => {
  it("excludes placeholderCanvas property on Image canvases if fileset does not have representative_image_url", async () => {
    const { manifest } = await setup(
      "mocks/work-1234-no-fileset-representative-image.json",
    );
    const { placeholderCanvas } = manifest.items[0];
    expect(placeholderCanvas).toEqual(undefined);
  });
});

describe("A/V Work as IIIF Manifest response transformer", () => {
  it("transforms a Video work response to minimal Manifest", async () => {
    const { manifest } = await setup("mocks/work-video-5678.json");
    expect(manifest.type).toEqual("Manifest");
  });

  it("renders duration on AV canvases", async () => {
    const { manifest } = await setup("mocks/work-video-5678.json");
    expect(manifest.items[0].duration).toEqual(5.599);
  });

  it("omits duration on auxiliary image canvases of AV works", async () => {
    const { manifest } = await setup("mocks/work-video-5678.json");
    const imageCanvases = manifest.items.filter(
      (canvas: { items: { items: { body: { type: string } }[] }[] }) =>
        canvas.items[0].items[0].body.type === "Image",
    );

    expect(imageCanvases.length).toBeGreaterThan(0);
    for (const canvas of imageCanvases) {
      expect(canvas).not.toHaveProperty("duration");
      expect(canvas.items[0].items[0].body).not.toHaveProperty("duration");
    }
  });

  it("renders annotation for type: Sound and Video", async () => {
    const { source, manifest } = await setup("mocks/work-video-5678.json");
    const annotation = manifest.items[0].items[0].items[0];

    expect(annotation.body.duration).toEqual(5.599);
    expect(annotation.body.type).toEqual("Video");
    expect(annotation.body.format).toEqual("application/x-mpegurl");
    expect(annotation.body.id).toEqual(source.file_sets[0].streaming_url);
  });

  it("renders a label for AnnotationPage with default value", async () => {
    const { manifest } = await setup("mocks/work-video-5678.json");
    const annotationPageLabel = manifest.items[1].annotations[0].label["en"][0];
    expect(annotationPageLabel).toEqual("Chapters");
  });
});

describe("404 network response", () => {
  it("returns as expected", async () => {
    const response = {
      status: 404,
      body: testFixture("mocks/missing-work-1234.json"),
    };
    const result = await transform(response);
    expect(result.status).toEqual(404);
  });
});

describe("IIIF Multiple Choice of Images in a Single View", () => {
  it("creates a Choice annotation when there are alternate file sets", async () => {
    const { manifest } = await setup("mocks/work-1234-choice.json");
    expect(manifest.type).toEqual("Manifest");
    expect(Array.isArray(manifest.items) && manifest.items.length > 0).toBe(
      true,
    );

    for (const canvas of manifest.items) {
      const annotation = canvas.items[0]?.items[0];
      expect(annotation).toBeDefined();
      expect(annotation.body).toBeDefined();

      if (annotation.body.type === "Choice") {
        expect(
          Array.isArray(annotation.body.items) &&
            annotation.body.items.length > 0,
        ).toBe(true);
      }
    }
  });

  it("ensures the primary file set appears first in the Choice annotation", async () => {
    const { manifest, source } = await setup("mocks/work-1234-choice.json");

    // Group file sets by `group_with` field
    const fileSetGroups: Record<string, unknown[]> = {};
    for (const fileSet of source.file_sets) {
      const groupKey = fileSet.group_with || fileSet.id;
      if (!fileSetGroups[groupKey]) {
        fileSetGroups[groupKey] = [];
      }
      fileSetGroups[groupKey].push(fileSet);
    }

    for (const canvas of manifest.items) {
      const annotation = canvas.items[0]?.items[0];
      expect(annotation).toBeDefined();
      expect(annotation.body).toBeDefined();

      if (annotation.body.type === "Choice") {
        const choiceItems = annotation.body.items as Array<{ id: string }>;
        expect(Array.isArray(choiceItems) && choiceItems.length > 0).toBe(true);

        // Find the group of file sets this canvas corresponds to
        const expectedGroup = Object.values(fileSetGroups).find((group) =>
          (group as Array<{ id: string }>).some((fs) =>
            choiceItems.some((ci) => ci.id.includes(fs.id)),
          ),
        ) as Array<{ id: string; group_with?: string }> | undefined;

        expect(expectedGroup).toBeDefined();

        // Determine the primary file set
        const primaryFileSet =
          expectedGroup!.find((fs) =>
            expectedGroup!.some((gfs) => gfs.group_with === fs.id),
          ) || expectedGroup![0];

        const firstChoiceItemId = choiceItems[0]?.id;
        expect(firstChoiceItemId.includes(primaryFileSet.id)).toBe(true);
      }
    }
  });

  it("does not create a Choice annotation when there is only one file set", async () => {
    const { manifest } = await setup("mocks/work-1234-choice.json");

    for (const canvas of manifest.items) {
      const annotation = canvas.items[0]?.items[0];
      expect(annotation).toBeDefined();
      expect(annotation.body).toBeDefined();

      if (Array.isArray(annotation.body.items)) {
        expect(annotation.body.items.length > 0).toBe(true);
      } else {
        expect(annotation.body.type !== "Choice").toBe(true);
      }
    }
  });
});

for (const workType of ["Image", "Video"]) {
  it(`orients ${workType} work image canvases using EXIF from file-set records`, async () => {
    const response = JSON.parse(testFixture("mocks/work-1234.json"));
    const fileSet = response._source.file_sets[0];
    Object.assign(fileSet, {
      mime_type: "image/jpeg",
      role: workType === "Image" ? "Access" : "Auxiliary",
      width: 224,
      height: 1351,
    });
    delete fileSet.extracted_metadata;
    response._source.work_type = workType;
    response._source.file_sets = [fileSet];
    server.use(
      http.post(osUrl(/\/_search$/), async ({ request }) => {
        const query = (await request.json()) as {
          _source: string[];
          query: { bool: { must: unknown[]; filter: unknown[] } };
        };
        expect(query._source).toEqual([
          "id",
          "annotations",
          "extracted_metadata.exif.value.orientation",
          "extracted_metadata.exif.value.imageWidth",
          "extracted_metadata.exif.value.imageHeight",
        ]);
        expect(query.query.bool.must).not.toContainEqual({
          term: { role: "Access" },
        });
        expect(query.query.bool.filter).toContainEqual({
          term: { published: true },
        });
        return HttpResponse.json({
          hits: {
            hits: [
              {
                _source: {
                  id: fileSet.id,
                  extracted_metadata: {
                    exif: { value: { orientation: "Rotate 270 CW" } },
                  },
                },
              },
            ],
          },
        });
      }),
    );
    const result = await transform({
      status: 200,
      body: JSON.stringify(response),
    });
    const manifest = await result.json();
    const canvas = manifest.items[0];
    expect([canvas.width, canvas.height]).toEqual([1351, 224]);
    const body = canvas.items[0].items[0].body;
    expect([body.width, body.height]).toEqual([1351, 224]);
    expect([
      canvas.placeholderCanvas.width,
      canvas.placeholderCanvas.height,
    ]).toEqual([640, 106]);
  });
}

describe("file-set metadata enrichment", () => {
  it.each(["Access", "Auxiliary"])(
    "only advertises transcription search for Access file sets (%s)",
    async (role) => {
      const response = JSON.parse(testFixture("mocks/work-1234.json"));
      const fileSet = response._source.file_sets[0];
      Object.assign(fileSet, {
        role,
        mime_type: "image/jpeg",
        width: undefined,
        height: undefined,
      });
      delete fileSet.extracted_metadata;
      response._source.work_type = "Image";
      response._source.file_sets = [fileSet];
      server.use(
        http.post(osUrl(/\/_search$/), () =>
          HttpResponse.json({
            hits: {
              hits: [
                {
                  _source: {
                    id: fileSet.id,
                    extracted_metadata: {
                      exif: {
                        value: {
                          orientation: "Rotate 270 CW",
                          imageWidth: 224,
                          imageHeight: 1351,
                        },
                      },
                    },
                    annotations: [
                      {
                        id: "transcription-1",
                        type: "transcription",
                        content: "Example text",
                      },
                    ],
                  },
                },
              ],
            },
          }),
        ),
      );

      const result = await transform({
        status: 200,
        body: JSON.stringify(response),
      });
      expect(result.status).toBe(200);
      const manifest = await result.json();
      const canvas = manifest.items[0];
      expect([canvas.width, canvas.height]).toEqual([1351, 224]);
      const body = canvas.items[0].items[0].body;
      expect([body.width, body.height]).toEqual([1351, 224]);
      if (role === "Access") {
        expect(manifest.service).toEqual([
          {
            id: `${dcApiEndpoint()}/works/${response._source.id}/search?as=iiif`,
            type: "SearchService2",
          },
        ]);
        expect(canvas.annotations).toEqual([
          {
            id: `${dcApiEndpoint()}/file-sets/${fileSet.id}/annotations?as=iiif`,
            type: "AnnotationPage",
          },
        ]);
      } else {
        expect(manifest).not.toHaveProperty("service");
        expect(canvas).not.toHaveProperty("annotations");
      }
    },
  );
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

describe("Provenance service in the Manifest", () => {
  const signingEnv = {
    C2PA_CERTIFICATE: testFixture("c2pa/test-chain.pem"),
    C2PA_KEY: testFixture("c2pa/test-key.pem"),
  };
  const provenance = (model: string, id: string) => ({
    id: `${dcApiEndpoint()}/${model}/${id}/provenance?as=iiif`,
    type: "ProvenanceService",
    profile: `${dcApiEndpoint()}/spec/provenance/0`,
  });
  const contexts = () => [
    `${dcApiEndpoint()}/context/provenance.json`,
    "http://iiif.io/api/presentation/3/context.json",
  ];

  beforeEach(() => setupEnv({ PRESERVATION_BUCKET: "preservation.test" }));

  // The work fixture, with `c2pa_manifest` indexed on the file sets given.
  async function manifestFor(
    fixture: string,
    credentialed: string[] = [],
  ): Promise<Json> {
    const doc = JSON.parse(testFixture(fixture));
    for (const fileSet of doc._source.file_sets) {
      if (credentialed.includes(fileSet.id)) {
        fileSet.c2pa_manifest = true;
      }
    }
    const result = await transform({ status: 200, body: JSON.stringify(doc) });
    return await result.json();
  }

  it("is left out where signing isn't configured", async () => {
    const manifest = await manifestFor("mocks/work-1234.json");
    expect(manifest.service).toBeUndefined();
    expect(manifest["@context"]).toEqual(
      "http://iiif.io/api/presentation/3/context.json",
    );
  });

  it("follows the search service and adds the extension context", async () => {
    setupEnv(signingEnv);
    server.use(
      http.post(osUrl(/\/_search$/), () =>
        HttpResponse.json({
          hits: {
            total: { value: 1 },
            hits: [
              {
                _source: {
                  id: "076dcbd8-8c57-40e8-bdf7-dc9153c87a36",
                  annotations: [{ type: "transcription", content: "text" }],
                },
              },
            ],
          },
        }),
      ),
    );
    const manifest = await manifestFor("mocks/work-1234.json");
    expect(manifest.service).toEqual([
      {
        id: `${dcApiEndpoint()}/works/1234/search?as=iiif`,
        type: "SearchService2",
      },
      provenance("works", "1234"),
    ]);
    expect(manifest["@context"]).toEqual(contexts());
  });

  it("goes after the image service on a credentialed file set's body", async () => {
    const manifest = await manifestFor("mocks/work-1234.json", [
      "076dcbd8-8c57-40e8-bdf7-dc9153c87a36",
    ]);
    const [credentialed, other] = manifest.items.map(
      (canvas: Json) => canvas.items[0].items[0].body,
    );
    expect(credentialed.service.map((s: Json) => s.type)).toEqual([
      "ImageService3",
      "ProvenanceService",
    ]);
    expect(credentialed.service[1]).toEqual(
      provenance("file-sets", "076dcbd8-8c57-40e8-bdf7-dc9153c87a36"),
    );
    expect(other.service.map((s: Json) => s.type)).toEqual(["ImageService3"]);
    // A file set's service needs the extension context even where the work
    // isn't signed.
    expect(manifest["@context"]).toEqual(contexts());
  });

  it("is the only service on a credentialed A/V body", async () => {
    const source = JSON.parse(
      testFixture("mocks/work-video-5678.json"),
    )._source;
    const [fileSet] = source.file_sets;
    const manifest = await manifestFor("mocks/work-video-5678.json", [
      fileSet.id,
    ]);
    const body = manifest.items[0].items[0].items[0].body;
    expect(body.service).toEqual([provenance("file-sets", fileSet.id)]);
  });

  it("is left off bodies where the preservation bucket isn't configured", async () => {
    setupEnv({ PRESERVATION_BUCKET: "" });
    const manifest = await manifestFor("mocks/work-1234.json", [
      "076dcbd8-8c57-40e8-bdf7-dc9153c87a36",
    ]);
    const body = manifest.items[0].items[0].items[0].body;
    expect(body.service.map((s: Json) => s.type)).toEqual(["ImageService3"]);
  });
});
