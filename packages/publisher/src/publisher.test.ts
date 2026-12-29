import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEPLOY_REQUEST_OUTPUT,
  executePustakaCleanup,
  fetchLiveRendererManifest,
  recordDeployDispatch,
  resolveConsumerRuntimeConfig,
  resolveReleaseDeployDispatch,
} from "./index";

const ENV_KEYS = [
  "CI",
  "GITHUB_ACTIONS",
  "SITE_URL",
  "NEXT_PUBLIC_APP_URL",
  "PROD_SITE_URL",
  "CONTENT_RUNTIME_TOKEN",
  "PROD_CONTENT_RUNTIME_TOKEN",
  "PUSTAKA_ALLOW_SKIP_CONSUMER_CHECKS",
  "ACEMYREVISION_DEPLOY_SURFACE",
  "ACEMYREVISION_DEPLOY_OUTPUT",
] as const;

describe("Corpus publisher consumer runtime & deploy dispatch fail-closed checks", () => {
  const savedEnv = new Map<string, string | undefined>();
  const tempDirs: string[] = [];

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    for (const key of ENV_KEYS) {
      const prev = savedEnv.get(key);
      if (prev === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev;
      }
    }
  });

  it("fails closed in CI and --prod when SITE_URL or CONTENT_RUNTIME_TOKEN is unset, even if allowSkipInDev is true", async () => {
    expect(() =>
      resolveConsumerRuntimeConfig(true, { allowSkipInDev: true })
    ).toThrow(
      /Production releases require PROD_SITE_URL \/ SITE_URL and PROD_CONTENT_RUNTIME_TOKEN \/ CONTENT_RUNTIME_TOKEN/
    );

    await expect(
      fetchLiveRendererManifest(true, { allowSkipInDev: true })
    ).rejects.toThrow(/Production releases require/);

    process.env.CI = "true";
    process.env.PUSTAKA_ALLOW_SKIP_CONSUMER_CHECKS = "1";
    process.env.SITE_URL = "https://acemyrevision.com";
    expect(() =>
      resolveConsumerRuntimeConfig(false, { allowSkipInDev: true })
    ).toThrow(/CI releases require CONTENT_RUNTIME_TOKEN/);

    await expect(
      fetchLiveRendererManifest(false, { allowSkipInDev: true })
    ).rejects.toThrow(/CI releases require CONTENT_RUNTIME_TOKEN/);
  });

  it("fails closed by default in local dev and only allows skipping with explicit local dev flag", async () => {
    expect(() => resolveConsumerRuntimeConfig(false)).toThrow(
      /--allow-skip-consumer-checks/
    );

    expect(
      resolveConsumerRuntimeConfig(false, { allowSkipInDev: true })
    ).toBeNull();
    await expect(
      fetchLiveRendererManifest(false, { allowSkipInDev: true })
    ).resolves.toBeNull();

    process.env.PUSTAKA_ALLOW_SKIP_CONSUMER_CHECKS = "1";
    expect(resolveConsumerRuntimeConfig(false)).toBeNull();
  });

  it("enforces fail-closed ACEMYREVISION_DEPLOY_SURFACE & writes deploy=true to ACEMYREVISION_DEPLOY_OUTPUT (Nakafa/Aksara dispatch standard)", async () => {
    // Missing surface fails closed in CI and prod even with allowSkipInDev
    expect(() =>
      resolveReleaseDeployDispatch(true, { allowSkipInDev: true })
    ).toThrow(/Production releases require ACEMYREVISION_DEPLOY_SURFACE/);

    process.env.CI = "true";
    expect(() =>
      resolveReleaseDeployDispatch(false, { allowSkipInDev: true })
    ).toThrow(/CI releases require ACEMYREVISION_DEPLOY_SURFACE/);

    // Invalid surface value fails closed
    process.env.ACEMYREVISION_DEPLOY_SURFACE = "invalid";
    expect(() => resolveReleaseDeployDispatch(false)).toThrow(
      /Invalid ACEMYREVISION_DEPLOY_SURFACE value 'invalid'/
    );

    // deployed without output path fails closed
    process.env.ACEMYREVISION_DEPLOY_SURFACE = "deployed";
    expect(() => resolveReleaseDeployDispatch(false)).toThrow(
      /ACEMYREVISION_DEPLOY_SURFACE=deployed requires ACEMYREVISION_DEPLOY_OUTPUT/
    );

    // surface=none skips writing
    process.env.ACEMYREVISION_DEPLOY_SURFACE = "none";
    expect(await recordDeployDispatch("rel_dev_1", false)).toBe(false);

    // surface=deployed appends deploy=true\n preserving prior outputs
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "corpus-dispatch-"));
    tempDirs.push(tempDir);
    const outputFile = path.join(tempDir, "github_output");
    fs.writeFileSync(outputFile, "previous=kept\n", "utf8");

    process.env.ACEMYREVISION_DEPLOY_SURFACE = "deployed";
    process.env.ACEMYREVISION_DEPLOY_OUTPUT = outputFile;
    expect(await recordDeployDispatch("rel_prod_1", true)).toBe(true);
    expect(fs.readFileSync(outputFile, "utf8")).toBe(
      `previous=kept\n${DEPLOY_REQUEST_OUTPUT}`
    );
  });

  it("drives bounded compaction pages in executePustakaCleanup until idle", async () => {
    const prevUrl = process.env.CONVEX_URL;
    process.env.CONVEX_URL = "https://example.convex.cloud";
    try {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            status: "success",
            value: {
              complete: false,
              idle: false,
              deletedCatalogRows: 50,
              deletedMediaRefs: 0,
              deletedArtifacts: 0,
            },
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            status: "success",
            value: {
              complete: true,
              idle: true,
              deletedCatalogRows: 0,
              deletedMediaRefs: 3,
              deletedArtifacts: 12,
            },
          }),
        });
      vi.stubGlobal("fetch", fetchMock);

      await executePustakaCleanup({ prod: false });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const firstBody = JSON.parse(fetchMock.mock.calls[0][1].body as string);
      expect(firstBody.path).toBe(
        "contentRelease/mutations/compact:compactReleaseHistoryPage"
      );
      expect(firstBody.args).toMatchObject({ ignoreRetentionWindow: true });
    } finally {
      if (prevUrl === undefined) {
        delete process.env.CONVEX_URL;
      } else {
        process.env.CONVEX_URL = prevUrl;
      }
    }
  });
});
