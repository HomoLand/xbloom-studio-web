/**
 * Unit tests for Agent Connect & Smart Paste Import helpers.
 * Run: node --experimental-strip-types --test src/lib/agentHub.test.ts
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { BeanRecord } from "../api.ts";
import {
  MAX_PASTE_BYTES,
  MCP_TOKEN_PLACEHOLDER,
  SAMPLE_COFFEE_YAML,
  SAMPLE_FLASH_YAML,
  SAMPLE_TEA_YAML,
  buildBeanPrompt,
  buildMcpConfigSnippets,
  buildMcpEndpointUrl,
  createValidationGuard,
  formatByteLimitInfo,
  formatResourceLabel,
  formatValidationErrorMessage,
  parseRecipePasteBasic,
} from "./agentHub.ts";

const SAMPLE_BEAN: BeanRecord = {
  bean_id: "bean_1",
  name: "El Paraiso Lychee",
  roaster: "Dak Coffee",
  origin: "Colombia Cauca",
  process: "Anaerobic Washed",
  roast_level: "Light",
  altitude: "1950m",
  flavor_notes: "Lychee, white peach, jasmine",
  roast_date: "2026-12-01",
  status: "in_stock",
  weight_g: 250,
  remaining_g: 180,
  notes: "Open bag rest 14 days",
  recipe_count: 2,
};

describe("buildMcpEndpointUrl", () => {
  it("joins origin and endpoint without double slashes", () => {
    assert.equal(
      buildMcpEndpointUrl("https://studio.example.com/", "/api/mcp"),
      "https://studio.example.com/api/mcp",
    );
    assert.equal(
      buildMcpEndpointUrl("http://127.0.0.1:8787", "api/mcp/"),
      "http://127.0.0.1:8787/api/mcp",
    );
  });

  it("returns absolute endpoint as-is", () => {
    assert.equal(
      buildMcpEndpointUrl("https://ignored.local", "https://mcp.example.com/api/mcp/"),
      "https://mcp.example.com/api/mcp",
    );
  });
});

describe("buildMcpConfigSnippets", () => {
  it("generates all 4 client snippets using placeholder when token is missing", () => {
    const snippets = buildMcpConfigSnippets({
      endpointUrl: "https://studio.example.com/api/mcp",
    });

    const antigravity = JSON.parse(snippets.antigravity.code) as {
      mcpServers: { "xbloom-studio": { serverUrl: string; headers: { Authorization: string } } };
    };
    assert.equal(antigravity.mcpServers["xbloom-studio"].serverUrl, "https://studio.example.com/api/mcp");
    assert.equal(antigravity.mcpServers["xbloom-studio"].headers.Authorization, `Bearer ${MCP_TOKEN_PLACEHOLDER}`);
    assert.equal(snippets.antigravity.usesLiveToken, false);

    assert.match(snippets["claude-code"].code, /^claude mcp add --transport http /);
    assert.ok(snippets["claude-code"].code.includes("https://studio.example.com/api/mcp"));
    assert.ok(snippets["claude-code"].code.includes(MCP_TOKEN_PLACEHOLDER));

    assert.match(snippets.codex.code, /\[mcp_servers\.xbloom-studio\]/);
    assert.ok(snippets.codex.code.includes('url = "https://studio.example.com/api/mcp"'));
    assert.ok(snippets.codex.code.includes(`Bearer ${MCP_TOKEN_PLACEHOLDER}`));

    const generic = JSON.parse(snippets.generic.code) as {
      transport: string;
      url: string;
      headers: { Authorization: string };
    };
    assert.equal(generic.transport, "streamable-http");
    assert.equal(generic.url, "https://studio.example.com/api/mcp");
    assert.equal(generic.headers.Authorization, `Bearer ${MCP_TOKEN_PLACEHOLDER}`);
  });

  it("interpolates live newly minted token across all 4 clients", () => {
    const token = "xbt_live_secret_123";
    const snippets = buildMcpConfigSnippets({
      endpointUrl: "https://studio.example.com/api/mcp",
      token,
    });
    for (const snippet of Object.values(snippets)) {
      assert.equal(snippet.usesLiveToken, true);
      assert.ok(snippet.code.includes(token));
      assert.ok(!snippet.code.includes(MCP_TOKEN_PLACEHOLDER));
    }
  });
});

describe("buildBeanPrompt", () => {
  it("includes full bean metadata and schema for zh-CN hot coffee", () => {
    const prompt = buildBeanPrompt(SAMPLE_BEAN, "hot", "zh-CN");
    assert.ok(prompt.includes("El Paraiso Lychee"));
    assert.ok(prompt.includes("Dak Coffee"));
    assert.ok(prompt.includes("Anaerobic Washed"));
    assert.ok(prompt.includes("Omni Dripper 2"));
    assert.ok(prompt.includes("kind: hot"));
    assert.ok(prompt.includes("pours:"));
  });

  it("supports generic bean flash-brew and tea prompts in English", () => {
    const flash = buildBeanPrompt(null, "flash-brew", "en");
    assert.ok(flash.includes("Generic new bean"));
    assert.ok(flash.includes("kind: flash-brew"));
    assert.ok(flash.includes("ice_g:"));

    const tea = buildBeanPrompt(SAMPLE_BEAN, "tea", "en");
    assert.ok(tea.includes("kind: tea"));
    assert.ok(tea.includes("leaf_g:"));
    assert.ok(!tea.includes("Omni Dripper 2"));
  });
});

describe("createValidationGuard (Astra O3 stale response protection)", () => {
  it("accepts only the latest sequence and immediately invalidates on edit", () => {
    const guard = createValidationGuard();
    const req1 = guard.next();
    assert.equal(guard.isCurrent(req1), true);

    const req2 = guard.next();
    assert.equal(guard.isCurrent(req1), false);
    assert.equal(guard.isCurrent(req2), true);

    // User edits textarea while req2 is still in flight.
    guard.invalidate();
    assert.equal(guard.isCurrent(req2), false);

    const req3 = guard.next();
    assert.equal(guard.isCurrent(req3), true);
  });
});

describe("parseRecipePasteBasic", () => {
  it("parses sample hot, flash-brew, and tea YAML", () => {
    const hot = parseRecipePasteBasic(SAMPLE_COFFEE_YAML);
    assert.equal(hot.ok, true);
    if (hot.ok) {
      assert.equal(hot.sourceFormat, "yaml");
      assert.equal(hot.summary.kind, "hot");
      assert.equal(hot.summary.storageKind, "coffee");
      assert.equal(hot.summary.doseOrLeafG, 15);
      assert.equal(hot.summary.totalPourMl, 240);
      assert.equal(hot.summary.pourCount, 3);
    }

    const flash = parseRecipePasteBasic(SAMPLE_FLASH_YAML);
    assert.equal(flash.ok, true);
    if (flash.ok && flash.content.kind === "flash-brew") {
      assert.equal(flash.summary.kind, "flash-brew");
      assert.equal(flash.summary.iceG, 90);
      assert.equal(flash.summary.hotWaterMl, 150);
      assert.equal(flash.content.ratio, 10);
      assert.equal(flash.content.hot_water_ml, 150);
      assert.equal(flash.content.ice_g, 90);
      assert.equal(flash.content.water_ml, 240);
    }

    const tea = parseRecipePasteBasic(SAMPLE_TEA_YAML);
    assert.equal(tea.ok, true);
    if (tea.ok && tea.content.kind === "tea") {
      assert.equal(tea.summary.kind, "tea");
      assert.equal(tea.summary.storageKind, "tea");
      assert.equal(tea.summary.doseOrLeafG, 4);
      assert.ok(tea.content.pours[0]!.ml >= 40 && tea.content.pours[0]!.ml <= 100);
    }

    const yamlProto = parseRecipePasteBasic(
      "name: Bad\nkind: hot\n__proto__: polluted\ndose_g: 15\npours:\n  - ml: 100\n",
    );
    assert.equal(yamlProto.ok, false);
    if (!yamlProto.ok) assert.match(yamlProto.error, /Disallowed/i);
  });

  it("normalizes unit strings, japanese-iced alias, default dripper, and code fences", () => {
    const raw = [
      "```yaml",
      "name: Iced Colombia # trailing comment",
      "kind: japanese-iced",
      "dose_g: 15g",
      "grind: 50",
      "ice_g: 80g",
      "pours:",
      "  - label: Bloom",
      "    ml: 40ml",
      "    temp_c: 92°C",
      "    pattern: spiral",
      "    pause_s: 30s",
      "    flow_ml_s: 3.2 ml/s",
      "  - label: Main",
      "    ml: 90ml",
      "    temp_c: RT",
      "    pattern: center",
      "    pause_s: 15s",
      "    rpm: 90",
      "    flow_ml_s: 3.0",
      "```",
    ].join("\n");

    const res = parseRecipePasteBasic(raw);
    assert.equal(res.ok, true);
    if (res.ok && res.content.kind === "flash-brew") {
      assert.equal(res.content.dripper, "Omni Dripper 2");
      assert.equal(res.content.dose_g, 15);
      assert.equal(res.content.ice_g, 80);
      assert.equal(res.content.water_ml, 210);
      assert.equal(res.content.pours[0]?.temp_c, 92);
      assert.equal(res.content.pours[1]?.temp_c, "RT");
      assert.equal(res.content.pours[1]?.rpm, 0);
    }
  });

  it("parses valid JSON recipe", () => {
    const raw = JSON.stringify({
      name: "JSON Pour Over",
      kind: "hot",
      dose_g: 16,
      grind: 60,
      water_ml: 256,
      ratio: 16,
      pours: [
        { label: "Bloom", ml: 56, temp_c: 93, pattern: "spiral", pause_s: 30, rpm: 90, flow_ml_s: 3.2 },
        { label: "Main", ml: 200, temp_c: 92, pattern: "circular", pause_s: 15, rpm: 90, flow_ml_s: 3.2 },
      ],
    });
    const res = parseRecipePasteBasic(raw);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.sourceFormat, "json");
      assert.equal(res.summary.name, "JSON Pour Over");
      assert.equal(res.summary.totalPourMl, 256);
    }
  });

  it("rejects oversized UTF-8 payloads (> 32768 bytes)", () => {
    const big = "name: " + "豆".repeat(12_000);
    const info = formatByteLimitInfo(big);
    assert.equal(info.exceeded, true);
    assert.ok(info.bytes > MAX_PASTE_BYTES);

    const res = parseRecipePasteBasic(big);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.match(res.error, /32,768|bytes/i);
    }
  });

  it("rejects browser-unsafe path fields and malformed input", () => {
    const unsafe = parseRecipePasteBasic(JSON.stringify({ name: "x", local_path: "/etc/passwd", kind: "hot", dose_g: 15, pours: [{ ml: 100 }] }));
    assert.equal(unsafe.ok, false);
    if (!unsafe.ok) assert.match(unsafe.error, /Disallowed/i);

    const badJson = parseRecipePasteBasic("{not valid json");
    assert.equal(badJson.ok, false);
    if (!badJson.ok) assert.match(badJson.error, /Invalid JSON/i);

    const noPours = parseRecipePasteBasic("name: Empty\nkind: hot\ndose_g: 15\n");
    assert.equal(noPours.ok, false);
  });
});

describe("formatting helpers", () => {
  it("shortens knowledge and cabinet resource URIs", () => {
    assert.equal(formatResourceLabel("xbloom://knowledge/recipe-design"), "recipe-design");
    assert.equal(formatResourceLabel("xbloom://cabinet/summary"), "cabinet/summary");
    assert.equal(formatResourceLabel("custom://foo"), "custom://foo");
  });

  it("formats string and object validation errors safely", () => {
    assert.equal(formatValidationErrorMessage("bad grind"), "bad grind");
    assert.equal(formatValidationErrorMessage({ message: "pours mismatch" }), "pours mismatch");
    assert.equal(formatValidationErrorMessage({ category: "schema_error" }), "schema_error");
    assert.equal(formatValidationErrorMessage(null), "Recipe validation failed");
  });
});
