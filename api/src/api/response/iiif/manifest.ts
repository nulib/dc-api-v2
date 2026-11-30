import { dimensions } from "./dimensions.ts";
import { IIIFBuilder } from "iiif-builder";
import {
  dcApiEndpoint,
  dcUrl,
  openSearchEndpoint,
} from "../../../environment.ts";
import { transformError } from "../error.ts";
import { getWorkFileSets } from "../../opensearch.ts";
import { signingConfigured } from "../../c2pa.ts";
import {
  hasSourceCredentials,
  presentationContexts,
  provenanceService,
} from "../provenance/service.ts";
import {
  addSupplementingAnnotationToCanvas,
  addThumbnailToCanvas,
  buildAnnotationBody,
  hasTranscriptionContent,
  isAltFormat,
  isAudioVideo,
  isPDF,
  buildSupplementingAnnotation as _buildSupplementingAnnotation,
} from "./presentation-api/items.ts";
import { buildPlaceholderCanvas } from "./presentation-api/placeholder-canvas.ts";
import { metadataLabelFields } from "./presentation-api/metadata.ts";
import { nulLogo, provider } from "./presentation-api/provider.ts";
import { buildNavDate } from "./presentation-api/nav-date.ts";
import { ContentTypes } from "../content-types.ts";
import type { Paginator } from "../../pagination.ts";
import type {
  FileSetAnnotation,
  FileSetSource,
  NavPlace,
  WorkSource,
} from "./types.ts";

// deno-lint-ignore no-unused-vars
type _PaginatorUnused = Paginator;

export async function transform(
  response: { status: number; body: string },
  options: { allowPrivate?: boolean; allowUnpublished?: boolean } = {},
): Promise<Response> {
  if (response.status === 200) {
    const builder = new IIIFBuilder();
    const openSearchResponse = JSON.parse(response.body);
    const source = openSearchResponse._source as WorkSource;

    const manifestId = `${dcApiEndpoint()}/works/${source.id}?as=iiif`;

    const transcriptionMap = await fetchFileSetMetadata(source, options);
    const canvasAnnotations: Record<string, { id: string; type: string }> = {};

    const manifestNormalized = builder.createManifest(
      manifestId,
      (manifest) => {
        function buildCanvasFromFileSet(
          fileSet: FileSetSource,
          _index: number,
          isAuxiliary: boolean,
        ): void {
          const canvasId = fileSetCanvasId(fileSet);
          manifest.createCanvas(canvasId, (canvas) => {
            // Auxiliary file sets are painted as still images, which have no
            // duration; only time-based canvases get one.
            if (!isAuxiliary && isAudioVideo(source.work_type))
              canvas.duration = fileSet.duration || 1;

            Object.assign(canvas, dimensions(fileSet));
            canvas.addLabel(fileSet.label ?? "", "none");
            addThumbnailToCanvas(canvas, fileSet);

            const annotationId = `${canvasId}/annotation/0`;
            canvas.createAnnotation(annotationId, {
              id: annotationId,
              type: "Annotation",
              motivation: "painting",
              body: buildAnnotationBody(
                fileSet,
                isAuxiliary ? "Image" : source.work_type,
              ),
            });

            if (!isAuxiliary && fileSet.webvtt) {
              addSupplementingAnnotationToCanvas(canvas, canvasId, fileSet);
            }

            const transcriptions = transcriptionMap[fileSet.id];
            if (
              source.work_type === "Image" &&
              fileSet.role === "Access" &&
              transcriptions?.length
            ) {
              canvasAnnotations[canvasId] = {
                id: `${dcApiEndpoint()}/file-sets/${
                  fileSet.id
                }/annotations?as=iiif`,
                type: "AnnotationPage",
              };
            }
          });
        }

        manifest.addLabel(source.title || "No title", "none");
        if (source.description.length > 0)
          manifest.addSummary(source.description, "none");

        metadataLabelFields(source).forEach((item) => {
          if (item.value && (item.value as unknown[]).length > 0) {
            manifest.addMetadata({ none: [item.label] }, { none: item.value });
          }
        });

        const requiredStatement = [
          "Courtesy of Northwestern University Libraries",
        ];
        manifest.setRequiredStatement({
          label: { none: ["Attribution"] },
          value: {
            none: source.terms_of_use
              ? requiredStatement.concat(source.terms_of_use)
              : requiredStatement,
          },
        });

        const renderings: Record<string, unknown>[] = [];
        source.file_sets
          .filter((fs) => fs.role === "Auxiliary")
          .filter((fs) => isPDF(fs.mime_type))
          .forEach((fs) => {
            renderings.push({
              id: fs.download_url,
              type: "Text",
              label: { en: [fs.label ?? "Download PDF"] },
              format: "application/pdf",
            });
          });
        manifest.setRendering(renderings);

        if (source.rights_statement?.id)
          manifest.setRights(source.rights_statement.id);

        manifest.addThumbnail({
          id: source.thumbnail,
          type: "Image",
          width: 300,
          height: 300,
          format: "image/jpeg",
        });

        manifest.addSeeAlso({
          id: source.api_link,
          type: "Dataset",
          format: "application/json",
          label: {
            none: ["Northwestern University Libraries Digital Collections API"],
          },
        });

        manifest.setHomepage({
          id: `${dcUrl()}/items/${source.id}`,
          type: "Text",
          format: "text/html",
          label: {
            none: [
              "Homepage at Northwestern University Libraries Digital Collections",
            ],
          },
        });

        const collection = source.collection;
        if (collection?.id) {
          const collectionEndpoint = `${dcApiEndpoint()}/collections/${
            collection.id
          }`;
          manifest.setPartOf([
            {
              id: `${collectionEndpoint}?as=iiif`,
              type: "Collection",
              label: { none: [collection.title] },
              ...(collection.description && {
                summary: { none: [collection.description] },
              }),
              homepage: [
                {
                  id: `${dcUrl()}/collections/${collection.id}`,
                  type: "Text",
                  format: "text/html",
                  label: {
                    none: [
                      "Homepage at Northwestern University Libraries Digital Collections",
                    ],
                  },
                },
              ],
            },
          ]);
        }

        const fileSetGroups: Record<string, FileSetSource[]> = {};
        source.file_sets
          .filter((fs) => fs.role === "Access")
          .forEach((fs) => {
            const key = fs.group_with ?? fs.id;
            if (!fileSetGroups[key]) fileSetGroups[key] = [];
            fileSetGroups[key].push(fs);
          });

        Object.entries(fileSetGroups).forEach(([currentGroupKey, fileSets]) => {
          const matchingIdx = fileSets.findIndex(
            (fs) => fs.id === currentGroupKey,
          );
          if (matchingIdx > -1) {
            const [matching] = fileSets.splice(matchingIdx, 1);
            fileSets.unshift(matching);
          }
          const primaryFileSet = fileSets[0];
          const canvasId = fileSetCanvasId(primaryFileSet);

          manifest.createCanvas(canvasId, (canvas) => {
            if (isAudioVideo(source.work_type)) {
              canvas.duration = primaryFileSet.duration || 1;
            }
            Object.assign(canvas, dimensions(primaryFileSet));
            canvas.addLabel(primaryFileSet.label ?? "", "none");
            addThumbnailToCanvas(canvas, primaryFileSet);

            const annotationId = `${canvasId}/annotation/0`;
            const choiceBody =
              fileSets.length > 1
                ? {
                    type: "Choice",
                    items: fileSets.map((fs) =>
                      buildAnnotationBody(fs, source.work_type),
                    ),
                  }
                : buildAnnotationBody(primaryFileSet, source.work_type);

            canvas.createAnnotation(annotationId, {
              id: annotationId,
              type: "Annotation",
              motivation: "painting",
              body: choiceBody,
            });

            if (primaryFileSet.webvtt) {
              addSupplementingAnnotationToCanvas(
                canvas,
                canvasId,
                primaryFileSet,
              );
            }

            const transcriptions = transcriptionMap[primaryFileSet.id];
            if (
              source.work_type === "Image" &&
              primaryFileSet.role === "Access" &&
              transcriptions?.length
            ) {
              canvasAnnotations[canvasId] = {
                id: `${dcApiEndpoint()}/file-sets/${
                  primaryFileSet.id
                }/annotations?as=iiif`,
                type: "AnnotationPage",
              };
            }
          });
        });

        source.file_sets
          .filter((fs) => fs.role === "Auxiliary")
          .filter((fs) => !isAltFormat(fs.mime_type))
          .forEach((fs, index) => buildCanvasFromFileSet(fs, index, true));

        if (source.behavior) {
          manifest.addBehavior(source.behavior.toLowerCase());
        }
      },
    );

    const jsonManifest = builder.toPresentation3({
      id: manifestNormalized.id,
      type: "Manifest",
    }) as Record<string, unknown>;

    for (
      let i = 0;
      i < (jsonManifest.items as Record<string, unknown>[]).length;
      i++
    ) {
      const canvas = (jsonManifest.items as Record<string, unknown>[])[i];

      type BodyItem = { body?: { type: string } };
      type AnnoPage = { items?: BodyItem[] };
      const annoPage = (canvas?.items as AnnoPage[] | undefined)?.[0];
      if (annoPage?.items?.[0]?.body?.type === "Image") {
        const { id, thumbnail } = canvas as {
          id: string;
          thumbnail?: Record<string, unknown>[];
        };
        if (thumbnail) {
          const placeholderFileSet = source.file_sets.find(
            (fs) =>
              fs.representative_image_url ===
              (thumbnail[0].service as Record<string, string>[])[0]["id"],
          );

          if (
            placeholderFileSet &&
            placeholderFileSet.width &&
            placeholderFileSet.height
          ) {
            (canvas as Record<string, unknown>).placeholderCanvas =
              buildPlaceholderCanvas(id, placeholderFileSet);
          }
        }
      }

      if (canvasAnnotations[(canvas as { id: string }).id]) {
        (canvas as Record<string, unknown>).annotations = [
          canvasAnnotations[(canvas as { id: string }).id],
        ];
      }
    }

    const services: Record<string, unknown>[] = [];
    if (Object.keys(transcriptionMap).length > 0) {
      services.push({
        id: `${dcApiEndpoint()}/works/${source.id}/search?as=iiif`,
        type: "SearchService2",
      });
    }
    // Only where `?as=c2pa` signs, the same test as the work's `Link` header.
    if (signingConfigured()) {
      services.push(provenanceService("works", source.id));
    }
    if (services.length > 0) {
      (jsonManifest as Record<string, unknown>).service = services;
    }
    // The extension's context, wherever its services may appear.
    if (
      signingConfigured() ||
      source.file_sets.some((fs) => hasSourceCredentials(fs))
    ) {
      (jsonManifest as Record<string, unknown>)["@context"] =
        presentationContexts();
    }
    (jsonManifest as Record<string, unknown>).provider = [provider];
    (jsonManifest as Record<string, unknown>).logo = [nulLogo];
    const navPlace = buildNavPlace(source);
    if (navPlace) (jsonManifest as Record<string, unknown>).navPlace = navPlace;
    const navDate = buildNavDate(source);
    if (navDate) (jsonManifest as Record<string, unknown>).navDate = navDate;

    return new Response(JSON.stringify(jsonManifest), {
      status: 200,
      headers: { "content-type": ContentTypes.IIIF_JSON_LD },
    });
  }
  return transformError(response);
}

function fileSetCanvasId(fileSet: FileSetSource): string {
  return `${dcApiEndpoint()}/file-sets/${fileSet.id}?as=iiif`;
}

async function fetchFileSetMetadata(
  source: WorkSource,
  options: { allowPrivate?: boolean; allowUnpublished?: boolean },
): Promise<Record<string, Record<string, unknown>[]>> {
  if (
    source.work_type !== "Image" &&
    !source.file_sets.some((fileSet) => fileSet.mime_type.startsWith("image/"))
  )
    return {};
  if (!openSearchEndpoint()) return {};

  const response = await getWorkFileSets(source.id, {
    allowPrivate: options.allowPrivate ?? false,
    allowUnpublished: options.allowUnpublished ?? false,
    source: [
      "id",
      "annotations",
      "extracted_metadata.exif.value.orientation",
      "extracted_metadata.exif.value.imageWidth",
      "extracted_metadata.exif.value.imageHeight",
    ],
  });

  if (response.status !== 200) return {};

  const body = JSON.parse(response.body);
  const hits: Record<string, unknown>[] = body?.hits?.hits ?? [];

  return hits.reduce((acc: Record<string, Record<string, unknown>[]>, hit) => {
    const details = hit._source as Partial<FileSetSource> | undefined;
    const fileSetId = details?.id;
    // Work documents omit EXIF. Enrich only file sets already included in the work,
    // using the same publication/visibility filters as the transcription lookup.
    const fileSet = source.file_sets.find((item) => item.id === fileSetId);
    if (fileSet && details?.extracted_metadata?.exif) {
      fileSet.extracted_metadata = {
        ...fileSet.extracted_metadata,
        exif: details.extracted_metadata.exif,
      };
    }
    if (fileSet?.role !== "Access") return acc;
    const annotations = (
      (hit._source as { annotations?: FileSetAnnotation[] })?.annotations ?? []
    )
      .filter((annotation) => annotation.type === "transcription")
      .filter(hasTranscriptionContent);
    if (fileSetId && annotations.length > 0) {
      acc[fileSetId] = annotations as unknown as Record<string, unknown>[];
    }
    return acc;
  }, {});
}

function buildNavPlace(source: WorkSource): Record<string, unknown> | null {
  const navPlace = source.navPlace ?? source.nav_place;
  if (!Array.isArray(navPlace)) return null;

  const pointFeatures = navPlace
    .filter(
      (place): place is NavPlace =>
        !!place?.coordinates &&
        Array.isArray(place.coordinates) &&
        place.coordinates.length >= 2 &&
        !!place.label,
    )
    .map((place) => {
      const feature: Record<string, unknown> = {
        type: "Feature",
        geometry: { type: "Point", coordinates: place.coordinates },
        properties: { label: { en: [place.label] } },
      };
      if (place.id) feature.id = place.id;
      if (place.summary) {
        (feature.properties as Record<string, unknown>).summary = {
          en: [place.summary],
        };
      }
      return feature;
    });

  if (!pointFeatures.length) return null;

  return { type: "FeatureCollection", features: pointFeatures };
}
