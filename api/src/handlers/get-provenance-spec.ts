import {
  provenanceContextDocument,
  provenanceSchema,
} from "../api/response/provenance/spec/index.ts";
import status from "http-status-codes";

// The profile a ProvenanceService names. Its URI is also the schema's `$id`.
export const schemaHandler = async (): Promise<Response> => {
  return new Response(JSON.stringify(provenanceSchema()), {
    status: status.OK,
    headers: { "content-type": "application/schema+json" },
  });
};

// The JSON-LD context for the terms the profile adds.
export const contextHandler = async (): Promise<Response> => {
  return new Response(JSON.stringify(provenanceContextDocument()), {
    status: status.OK,
    headers: { "content-type": "application/ld+json" },
  });
};
