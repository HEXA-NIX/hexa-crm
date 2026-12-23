import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();

describe("Dev server loopback bind hardening (Issue #110)", () => {
  it("defaults vite dev server host to loopback 127.0.0.1 instead of 0.0.0.0 while preserving TAURI_DEV_HOST opt-in", () => {
    const config = readFileSync(resolve(root, "vite.config.js"), "utf8");
    expect(config).toContain("const host = process.env.TAURI_DEV_HOST;");
    expect(config).toContain('host: host || "127.0.0.1"');
    expect(config).not.toContain("0.0.0.0");
  });

  it("does not expose any package.json script on 0.0.0.0", () => {
    const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")) as {
      scripts?: Record<string, string>;
    };
    const scripts = Object.entries(pkg.scripts ?? {});
    expect(scripts.length).toBeGreaterThan(0);
    for (const [name, value] of scripts) {
      expect(value, `package.json script "${name}"`).not.toMatch(/0\.0\.0\.0/);
    }
  });

  it("does not pass --host 0.0.0.0 or expose 0.0.0.0 binds in any GitHub workflow", () => {
    const workflowsDir = resolve(root, ".github/workflows");
    const workflowFiles = readdirSync(workflowsDir).filter((file) =>
      /\.(ya?ml)$/i.test(file),
    );
    expect(workflowFiles.length).toBeGreaterThan(0);

    for (const file of workflowFiles) {
      const content = readFileSync(resolve(workflowsDir, file), "utf8");
      expect(content, `.github/workflows/${file}`).not.toMatch(/0\.0\.0\.0/);
    }
  });
});
