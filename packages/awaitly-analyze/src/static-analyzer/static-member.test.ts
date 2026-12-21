import { describe, expect, it } from "vitest";
import { extractFunctionName } from "../types";
import { depKeyOf } from "./static-member";

describe("extractFunctionName", () => {
  it("names a bracket key whole", () => {
    expect(extractFunctionName('deps["billing.load"]')).toBe("billing.load");
    expect(extractFunctionName("deps.load")).toBe("load");
    expect(() => extractFunctionName(String.raw`deps["\x61"]`)).not.toThrow();
  });
});

describe("depKeyOf", () => {
  it("reads dot and JSON bracket keys", () => {
    expect(depKeyOf("deps.load")).toBe("load");
    expect(depKeyOf("ctx.deps.load")).toBe("load");
    expect(depKeyOf('deps["load-user"]')).toBe("load-user");
    expect(depKeyOf(String.raw`deps["a\"b"]`)).toBe('a"b');
  });

  it("leaves raw source that is not a JSON string unmatched instead of throwing", () => {
    expect(depKeyOf(String.raw`deps["\x61"]`)).toBeUndefined();
    expect(depKeyOf('deps["a\tb"]')).toBeUndefined();
  });
});
