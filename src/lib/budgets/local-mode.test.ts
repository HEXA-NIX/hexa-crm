import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("presupuestos local-mode guidance contract", () => {
  it("disables creation and displays guided PostgreSQL instructions in browser local mode", () => {
    const source = readFileSync("src/routes/presupuestos/+page.svelte", "utf8");
    expect(source).toContain("WEB_DATA_MODE");
    expect(source).toContain("isLocalWebMode");
    expect(source).toContain("disabled={isLocalWebMode}");
    expect(source).toContain("Los presupuestos requieren PostgreSQL");
    expect(source).toContain("DATABASE_URL");
  });
});
