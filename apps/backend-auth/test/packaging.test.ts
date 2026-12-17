import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PRETTY_LOG_TRANSPORT } from "@thermis/server-kit";

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  dependencies?: Record<string, string>;
};

describe("packaging", () => {
  it("ships the LOG_FORMAT=pretty transport as a production dependency (the image installs only those)", () => {
    expect(manifest.dependencies?.[PRETTY_LOG_TRANSPORT]).toBeDefined();
  });
});
