import { createServiceFetchHandler } from "./app";

export interface Env {
  /**
   * Shared Bearer secret deployed strictly as an encrypted Cloudflare Worker
   * Secret (`wrangler secret put CORPUS_SERVICE_TOKEN`). Never placed in
   * `wrangler.jsonc` `vars`.
   */
  CORPUS_SERVICE_TOKEN?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const handler = createServiceFetchHandler({
        serviceToken: env.CORPUS_SERVICE_TOKEN,
      });
      return await handler(request);
    } catch {
      return Response.json(
        {
          ok: false,
          diagnostics: [
            {
              code: "INTERNAL_ERROR",
              message: "Internal server error.",
              field: "server",
            },
          ],
        },
        { status: 500 }
      );
    }
  },
};
