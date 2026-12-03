// Ollama `:cloud` proxy tags are listed by /api/tags but run on ollama.com: never advertised, and naming
// one in --models is rejected (VRAMGrid only hosts local GPU models).
import assert from "node:assert/strict";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { OllamaBackend, cloudModelIds, cloudModelsRejected, isOllamaCloudModel, selectOllamaModels } from "../src/backends/ollama";

describe("ollama: :cloud proxy detection", () => {
  it("flags remote_host, remote_model, size 0 and :cloud / -cloud names", () => {
    assert.equal(isOllamaCloudModel({ name: "x:1b", size: 10, remote_host: "https://ollama.com:443" }), true);
    assert.equal(isOllamaCloudModel({ name: "x:1b", size: 10, remote_model: "x" }), true);
    assert.equal(isOllamaCloudModel({ name: "x:1b", size: 0 }), true);
    assert.equal(isOllamaCloudModel({ name: "glm-4.6:cloud", size: 10 }), true);
    assert.equal(isOllamaCloudModel({ name: "gpt-oss:120b-CLOUD", size: 10 }), true);
    assert.equal(isOllamaCloudModel({ name: "my-cloud:latest", size: 10 }), true);
    // Local models, including ones whose size Ollama did not report.
    assert.equal(isOllamaCloudModel({ name: "llama3.2:3b", size: 2e9 }), false);
    assert.equal(isOllamaCloudModel({ name: "llama3.2:3b" }), false);
    assert.equal(isOllamaCloudModel({ name: "cloudy:7b", size: 4e9, remote_host: "", remote_model: null }), false);
  });

  it("drops :cloud tags in any case and keeps local :latest / :9b / :12b tags", () => {
    const tags = [
      { name: "glm-5.4:cloud", size: 10 },
      { name: "GLM-5.4:Cloud", size: 10 },
      { name: "llama3.2:latest", size: 2e9 },
      { name: "qwen3.5:9b", size: 6e9 },
      { name: "gemma4:12b", size: 8e9 },
    ];
    const { local, hiddenCloud } = selectOllamaModels(tags);
    assert.deepEqual(hiddenCloud, ["glm-5.4:cloud", "GLM-5.4:Cloud"]);
    assert.deepEqual(local.map((m) => m.name), ["llama3.2:latest", "qwen3.5:9b", "gemma4:12b"]);
  });

  it("drops cloud proxies by name and by remote_host / size 0", () => {
    const tags = [
      { name: "llama3.2:3b", size: 2e9 },
      { name: "glm-4.6:cloud", size: 0 },
      { name: "gpt-oss:120b-cloud", size: 384, remote_host: "https://ollama.com:443" },
    ];
    assert.deepEqual(selectOllamaModels(tags), { local: [tags[0]], hiddenCloud: ["glm-4.6:cloud", "gpt-oss:120b-cloud"] });
  });
});

describe("--models: cloud tags are rejected", () => {
  it("finds :cloud and -cloud ids in any case, and nothing else", () => {
    assert.deepEqual(
      cloudModelIds(["llama3.2:latest", "glm-5.4:cloud", "qwen3.5:9b", "GPT-OSS:120B-CLOUD", "gemma4:12b", "kimi-k2:Cloud:latest", "cloudy:7b"]),
      ["glm-5.4:cloud", "GPT-OSS:120B-CLOUD", "kimi-k2:Cloud:latest"],
    );
    assert.deepEqual(cloudModelIds(["llama3.2:latest", "qwen3.5:9b", "gemma4:12b"]), []);
    assert.deepEqual(cloudModelIds(null), []);
  });

  it("explains that only local GPU models are hosted", () => {
    const msg = cloudModelsRejected(["glm-5.4:cloud"]);
    assert.match(msg, /glm-5.4:cloud/);
    assert.match(msg, /VRAMGrid only hosts local GPU models/);
    assert.match(msg, /Remove them from --models/);
    assert.match(msg, /^[ -~]+$/, "ASCII only, so it pastes into every shell");
  });
});

describe("ollama: listModels", () => {
  let server: Server;
  let url: string;
  before(async () => {
    server = createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      if (req.url === "/api/show") return res.end(JSON.stringify({ model_info: {} }));
      res.end(
        JSON.stringify({
          models: [
            { name: "qwen2.5:0.5b", size: 397_821_319, digest: "b", details: { family: "qwen2" } },
            { name: "deepseek-v3.1:671b-cloud", size: 381, remote_model: "deepseek-v3.1:671b", remote_host: "https://ollama.com:443" },
            { name: "kimi-k2:cloud", size: 0 },
            { name: "nomic-embed-text:latest", size: 274_302_450, details: { family: "nomic-bert" } },
          ],
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  it("advertises only local weights by default and remembers what it skipped", async () => {
    const b = new OllamaBackend(url);
    assert.deepEqual((await b.listModels()).map((m) => m.id), ["qwen2.5:0.5b"]);
    assert.deepEqual(b.hiddenCloudModels, ["deepseek-v3.1:671b-cloud", "kimi-k2:cloud"]);
  });

  it("rejects a :cloud tag named in --models at CLI startup (exit 2, nothing enrolled)", () => {
    const r = spawnSync(process.execPath, ["--import", "tsx", "src/index.ts", "--backend", "mock", "--models", "llama3.2:3b,glm-5.4:cloud", "--orchestrator", "ws://127.0.0.1:9"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, P2P_SKIP_DOTENV: "1" },
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /glm-5.4:cloud.*VRAMGrid only hosts local GPU models/s);
  });
});
