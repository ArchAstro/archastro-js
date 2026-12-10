import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

// Hosted site pages (and other browser apps) bundle the SDK. A bundler with
// --platform=browser fails on any Node built-in (events, crypto, fs, ...)
// unless the app adds a polyfill, so the package entry must not import one.
// Node's optional `ws` is loaded through a runtime import the bundler cannot
// see, and only when there is no global WebSocket.
describe("browser bundle", () => {
  it("bundles src/index.ts for the browser without Node built-ins", async () => {
    const result = await build({
      entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url))],
      bundle: true,
      platform: "browser",
      format: "esm",
      write: false,
      logLevel: "silent",
    });

    expect(result.errors).toEqual([]);
    const text = result.outputFiles[0]!.text;
    expect(text).toContain("resolveRuntime");
    expect(text).not.toMatch(/from\s*["']node:/);
  });
});
