import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

describe("Dev server loopback bind hardening (Issue #110)", () => {
  it("defaults vite dev server host to loopback 127.0.0.1 instead of 0.0.0.0", () => {
    const config = readFileSync(resolve(root, "vite.config.js"), "utf8");
    expect(config).toContain('host: host || "127.0.0.1"');
    expect(config).not.toContain("0.0.0.0");
  });

  it("does not expose dev, preview, or cf:dev scripts on 0.0.0.0", () => {
    const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    const scripts = pkg.scripts ?? {};
    for (const name of ["dev", "preview", "cf:dev"]) {
      const value = scripts[name] ?? "";
      expect(value, `script ${name}`).not.toMatch(/0\.0\.0\.0/);
    }
  });
});
