// C1 Schema 迁移兼容性基线。scripts/schema.ts 迁移生成器后必须保留：
// 各作用域严格对象（additionalProperties: false）、scope 归属、必填键、
// 可省略字段不接受 null、代理 URL 的 format 注解。断言面向导出文档的
// 结构行为，不引入 JSON Schema 验证库。整体字节一致性由既有漂移用例覆盖。
import { describe, expect, test } from "bun:test";
import { schemaJson } from "../../../../scripts/schema";

type Json = Record<string, unknown>;
const document = JSON.parse(schemaJson) as Json;
const defs = document.$defs as Record<string, Json>;

// const 与单元素 enum、oneOf 与 anyOf 是等价的生成器差异，不作为基线。
function literalOf(field: Json): unknown {
  return (
    field.const ??
    (Array.isArray(field.enum) && field.enum.length === 1 ? field.enum[0] : undefined)
  );
}

describe("generated persisted schema shape", () => {
  // 严格性必须贯穿顶层与嵌套 collection 声明。
  test("keeps strict object enforcement at every document level", () => {
    for (const name of ["userConfig", "projectConfig", "localConfig", "reusableConfig"]) {
      const definition = defs[name]!;
      expect(definition.additionalProperties).toBe(false);
      const collections = (definition.properties as Json).collections as Json;
      expect((collections.additionalProperties as Json).additionalProperties).toBe(false);
    }
  });

  // scope 归属按属性有无区分；可省略字段不得接受 null。
  test("separates scopes by property presence, not by null acceptance", () => {
    const userProperties = defs.userConfig!.properties as Json;
    const projectProperties = defs.projectConfig!.properties as Json;
    const reusableProperties = defs.reusableConfig!.properties as Json;
    expect(userProperties).toHaveProperty("network");
    expect(projectProperties).not.toHaveProperty("network");
    expect(reusableProperties).not.toHaveProperty("use");
    expect(reusableProperties).not.toHaveProperty("agents");
    expect(reusableProperties).not.toHaveProperty("configSources");
    const use = userProperties.use as Json;
    expect(use.type).toBe("array");
    expect((use.items as Json).type).toBe("string");
    expect(JSON.stringify(use)).not.toContain('"null"');
  });

  // 每种来源保持可辨识的种类、各自的必需键与严格性。
  test("keeps discriminated source kinds with their required keys", () => {
    const sources = (defs.projectConfig!.properties as Json).sources as Json;
    const binding = sources.additionalProperties as Json;
    const variants = ((binding.oneOf ?? binding.anyOf) as Json[]) ?? [];
    expect(variants).toHaveLength(3);
    const byKind = new Map(
      variants.map((variant) => [literalOf((variant.properties as Json).kind as Json), variant]),
    );
    for (const [kind, required] of [
      ["local", ["kind", "path", "root"]],
      ["git", ["kind", "origin", "root", "ref"]],
      ["github", ["kind", "origin", "root", "ref"]],
    ] as const) {
      const variant = byKind.get(kind);
      expect({ kind, present: variant !== undefined }).toEqual({ kind, present: true });
      expect(variant!.required).toEqual(expect.arrayContaining([...required]));
      expect(variant!.required).toHaveLength(required.length);
      expect(variant!.additionalProperties).toBe(false);
    }
  });

  test("keeps the proxy URL format annotation", () => {
    const network = (defs.userConfig!.properties as Json).network as Json;
    expect((network.properties as Json).proxy).toMatchObject({
      format: "http-proxy-url",
      type: "string",
    });
  });
});
