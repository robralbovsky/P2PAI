// resolveModelAlias (nodes/model-alias.ts): untagged names fall back to `:latest`, the way Ollama names models.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveModelAlias } from "../src/nodes/model-alias";

const servedBy = (...ids: string[]) => (m: string) => ids.includes(m);

describe("resolveModelAlias", () => {
  it("prefers an exact match when both foo and foo:latest are served", () => {
    assert.equal(resolveModelAlias("foo", servedBy("foo", "foo:latest")), "foo");
    assert.equal(resolveModelAlias("foo:latest", servedBy("foo", "foo:latest")), "foo:latest");
  });

  it("resolves a tagless name to <name>:latest when only that is served", () => {
    assert.equal(resolveModelAlias("flint-1.1", servedBy("flint-1.1:latest")), "flint-1.1:latest");
  });

  it("never appends :latest to a name that already has a tag", () => {
    assert.equal(resolveModelAlias("qwen3.5:4b", servedBy()), "qwen3.5:4b");
    assert.equal(resolveModelAlias("qwen3.5:4b", servedBy("qwen3.5:4b:latest")), "qwen3.5:4b");
    assert.equal(resolveModelAlias("flint-1.1:custom", servedBy("flint-1.1:latest")), "flint-1.1:custom");
  });

  it("leaves a name nobody serves (in either form) unchanged", () => {
    assert.equal(resolveModelAlias("flint-1.1", servedBy("flint-1.2:latest")), "flint-1.1");
  });
});
