// AI search visibility helpers (web/lib/geo.ts) and the signup attribution parser (web/lib/attribution.ts).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { STARTER_CREDIT_MICROCENTS, formatUsd } from "@p2pai/shared/pricing";
import { MAX_AI_PROMPT_CHARS, parseAttribution } from "../../web/lib/attribution";
import { AI_CRAWLERS, COMPARE_PAGES, HARDWARE_PAGES, PAGE_UPDATED, PRIVATE_PATHS, PUBLIC_PATHS, faqJsonLd, jsonLdString, llmsTxt } from "../../web/lib/geo";

const form = (entries: Record<string, string>) => new Map(Object.entries(entries));

describe("llms.txt", () => {
  const live = llmsTxt({ siteUrl: "https://vramgrid.com/", apiUrl: "https://api.vramgrid.com", models: ["llama3.2:3b", "qwen3.5:4b"], toolModels: ["qwen3.5:4b"] });

  it("states the endpoint, starter credit and founding share from the shared constants", () => {
    assert.match(live, /^# VRAMGrid\n\n> /);
    assert.ok(live.includes("https://api.vramgrid.com/v1 "));
    assert.ok(live.includes(`${formatUsd(STARTER_CREDIT_MICROCENTS)} for every new account`));
    assert.ok(live.includes("Founding Hosts keep 100%"));
  });

  it("lists live models, or the fallback families when the catalog is unreadable", () => {
    assert.ok(live.includes("- llama3.2:3b\n- qwen3.5:4b"));
    const offline = llmsTxt({ siteUrl: "https://vramgrid.com", apiUrl: "https://api.vramgrid.com", models: null, toolModels: null });
    for (const m of ["qwen3.5", "flint-1.1", "gemma4", "qwen2.5-coder", "llama3.2"]) assert.ok(offline.includes(`- ${m}\n`), m);
  });

  it("says which live models offer tools, and that coding agents need one when none does", () => {
    assert.ok(live.includes("include tools. Right now: qwen3.5:4b\n"));
    assert.ok(!live.includes("none is live right now"));
    const none = llmsTxt({ siteUrl: "https://vramgrid.com", apiUrl: "https://api.vramgrid.com", models: ["llama3.2:3b"], toolModels: [] });
    assert.ok(none.includes("No live model lists it right now"));
    assert.ok(none.includes("none is live right now)"));
  });

  it("states the busy-grid answer, the 404 list and the Founding Host end date", () => {
    assert.ok(live.includes("answers at once with 429 no_capacity"));
    assert.ok(live.includes("Not available (404): embeddings"));
    assert.ok(live.includes("100% (0% platform fee) for the beta through March 31, 2027"));
  });

  it("links every comparison page and /ai-info with absolute URLs", () => {
    for (const p of COMPARE_PAGES) assert.ok(live.includes(`(https://vramgrid.com${p.path})`), p.path);
    assert.ok(live.includes("(https://vramgrid.com/ai-info)"));
  });
});

describe("crawler lists", () => {
  it("names every AI crawler the strategy requires and keeps comparisons public", () => {
    const bots = ["OAI-SearchBot", "ChatGPT-User", "GPTBot", "Claude-SearchBot", "Claude-User", "ClaudeBot", "PerplexityBot", "Google-Extended", "Googlebot", "Bingbot"];
    for (const bot of bots) assert.ok((AI_CRAWLERS as readonly string[]).includes(bot), bot);
    for (const p of [...COMPARE_PAGES.map((c) => c.path), ...HARDWARE_PAGES.map((h) => h.path), "/ai-info", "/docs", "/buyer", "/privacy"]) assert.ok((PUBLIC_PATHS as readonly string[]).includes(p), p);
  });

  it("never disallows a public page, and dates every one with a real ISO day", () => {
    for (const p of PUBLIC_PATHS) {
      assert.ok(!PRIVATE_PATHS.some((private_) => p.startsWith(private_)), p);
      const day = PAGE_UPDATED[p];
      assert.match(day ?? "", /^\d{4}-\d{2}-\d{2}$/, p);
      assert.equal(new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10), day, p);
    }
  });
});

describe("FAQPage JSON-LD", () => {
  it("is schema.org FAQPage and can't break out of its script tag", () => {
    const ld = faqJsonLd([{ q: "Is it </script><b>?", a: "Yes." }]);
    assert.equal(ld["@type"], "FAQPage");
    assert.equal(ld.mainEntity[0]!.acceptedAnswer.text, "Yes.");
    const s = jsonLdString(ld);
    assert.ok(!s.includes("<"));
    assert.deepEqual(JSON.parse(s), ld);
  });
});

describe("signup attribution parser", () => {
  it("is optional: nothing chosen or an unknown source saves nothing", () => {
    assert.equal(parseAttribution(form({})), null);
    assert.equal(parseAttribution(form({ hear_source: "" })), null);
    assert.equal(parseAttribution(form({ hear_source: "billboard" })), null);
  });

  it("keeps the AI fields only for the AI assistant source", () => {
    assert.deepEqual(parseAttribution(form({ hear_source: "search", ai_assistant: "claude", ai_prompt: "x" })), { source: "search" });
    assert.deepEqual(parseAttribution(form({ hear_source: "ai_assistant", ai_assistant: "claude", ai_prompt: "  best\n\tcheap  api " })), {
      source: "ai_assistant",
      ai_assistant: "claude",
      ai_prompt: "best cheap api",
    });
    assert.deepEqual(parseAttribution(form({ hear_source: "ai_assistant", ai_assistant: "skynet", ai_prompt: "   " })), { source: "ai_assistant" });
  });

  it("cuts long prompts by code point, never leaving half an emoji", () => {
    const r = parseAttribution(form({ hear_source: "ai_assistant", ai_prompt: "😀".repeat(MAX_AI_PROMPT_CHARS + 10) }));
    assert.equal(Array.from(r!.ai_prompt!).length, MAX_AI_PROMPT_CHARS);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(r)));
    assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(r!.ai_prompt!));
  });
});
