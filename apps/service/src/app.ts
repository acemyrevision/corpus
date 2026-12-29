import { handleCompileRequest } from "./routes/compile";
import { handleHealthRequest } from "./routes/health";

export interface ServiceFetchOptions {
  serviceToken?: string;
}

/**
 * Pure Web-standard Fetch API router shared by the Cloudflare Worker entrypoint
 * (`worker.ts`) and the local Node/Bun integration test server (`server.ts`).
 *
 * Contains zero Node-only HTTP/filesystem imports and zero request-scoped
 * module-global state.
 */
export function createServiceFetchHandler(
  options: ServiceFetchOptions = {}
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url, "http://localhost");
    if (request.method === "GET" && url.pathname === "/v1/health") {
      return handleHealthRequest();
    }
    if (request.method === "POST" && url.pathname === "/v1/compile") {
      return handleCompileRequest(request, {
        serviceToken: options.serviceToken,
      });
    }
    return Response.json(
      {
        ok: false,
        diagnostics: [
          {
            code: "NOT_FOUND",
            message: `No route matched ${request.method} ${url.pathname}`,
            field: "path",
          },
        ],
      },
      { status: 404 }
    );
  };
}
