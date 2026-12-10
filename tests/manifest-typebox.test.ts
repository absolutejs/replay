import { describe, expect, test } from "bun:test";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { manifest } from "../src/manifest";

describe("manifest schemas are typebox 1.x", () => {
  test("settings is a typebox 1.x object schema", () => {
    expect(Type.IsObject(manifest.settings)).toBe(true);
  });

  test("every tool input is a typebox 1.x object or union schema", () => {
    for (const [name, tool] of Object.entries(manifest.tools ?? {})) {
      expect({
        name,
        recognised: Type.IsObject(tool.input) || Type.IsUnion(tool.input),
      }).toEqual({ name, recognised: true });
    }
  });

  test("settings defaults are applied by Value.Default", () => {
    const settings = Value.Default(manifest.settings, {});
    expect(settings).toEqual({ maskAllInputs: true, project: "web" });
  });
});
