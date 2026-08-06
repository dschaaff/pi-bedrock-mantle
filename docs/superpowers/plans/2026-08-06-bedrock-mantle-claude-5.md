# Bedrock Mantle Claude 5 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add static Claude Sonnet 5 and Claude Opus 5 support to the existing `amazon-bedrock-mantle` provider without changing existing GPT behavior.

**Architecture:** Keep one provider registration and one token-protected loopback proxy. GPT models use pi's native `openai-responses` implementation through `/openai/v1/responses`; Claude models use model-level `anthropic-messages` and base-URL overrides through `/anthropic/v1/messages`. The proxy classifies exact paths, applies protocol-specific body handling and authentication, signs the exact forwarded bytes, and streams responses unchanged.

**Tech Stack:** TypeScript ES modules, Node.js `node:test`, pi 0.82.1 extension APIs, pi-ai OpenAI Responses and Anthropic Messages APIs, AWS SDK credential provider, Smithy SigV4, loopback HTTP proxy, native `fetch`/`Response`.

## Global Constraints

- Keep one provider ID: `amazon-bedrock-mantle`.
- Keep model discovery static; do not call Mantle's `/v1/models` endpoint at startup.
- Preserve all four existing GPT model IDs, metadata, routing, payload normalization, and behavior.
- Add only direct Mantle IDs `anthropic.claude-sonnet-5` and `anthropic.claude-opus-5`; do not add Bedrock Runtime geographic or global inference profiles.
- Accept only POST `/openai/v1/responses` and POST `/anthropic/v1/messages` after the random proxy token; reject query strings and every other path.
- Preserve Anthropic request bytes exactly after reading them; parse only to extract `model` for region routing.
- Keep SigV4 service `bedrock-mantle` and sign with the resolved endpoint region.
- Keep `AWS_BEARER_TOKEN_BEDROCK`; send it as `Authorization: Bearer` for OpenAI and `x-api-key` for Anthropic.
- Do not enable Anthropic strict tools, native deferred `tool_reference` blocks, session-affinity headers, or empty-signature replay.
- Enable adaptive thinking, eager tool input streaming, 5-minute/1-hour prompt caching, and cache control on tools for both Claude models.
- Automated tests must not require AWS credentials, network access, or paid inference.
- Treat pi 0.82.1 as the minimum supported and tested version.
- Do not add custom Anthropic serialization, SSE parsing, structured outputs, dynamic discovery, or cross-region retry.

---

## File Map

- Modify: `extensions/bedrock-mantle.ts` — discriminated model catalog, Claude regions, protocol classification, byte-preserving normalization, authentication, dual-protocol proxy, provider registration, diagnostics, and test exports.
- Modify: `test/bedrock-mantle.test.ts` — catalog, routing, normalization, authentication, proxy integration, provider registration, and diagnostics tests.
- Create: `test/bedrock-mantle.types.ts` — compile-time checks for the API-discriminated model union; included by `tsconfig.json` but excluded from the `*.test.ts` runtime glob.
- Modify: `README.md` — mixed-protocol usage, model table, routing, authentication, caching, limitations, pricing, and verified behavior.
- Modify: `package.json` — mixed-protocol description and pi peer dependency floor.
- Modify: `package-lock.json` — root package metadata synchronized by npm.
- No change: `tsconfig.json` — it already includes `extensions/**/*.ts` and `test/**/*.ts`, so the new type-check fixture is compiled.

---

### Task 1: Add the API-Discriminated Claude Catalog and Region Routing

**Files:**
- Modify: `extensions/bedrock-mantle.ts:51-132`
- Modify: `test/bedrock-mantle.test.ts:1-67`
- Create: `test/bedrock-mantle.types.ts`

**Interfaces:**
- Produces: exported type `MantleModel = OpenAIMantleModel | AnthropicMantleModel`.
- Produces: `MODELS` as a readonly API-discriminated catalog exposed as `__testing.models`.
- Produces: Claude entries in `MODEL_REGIONS`, consumed by the existing `resolveEndpoint(modelId)`.
- Preserves: current GPT thinking maps and OpenAI compatibility values unchanged.

- [ ] **Step 1: Add failing runtime catalog tests**

Add `models` assertions to `test/bedrock-mantle.test.ts`:

```ts
describe("model catalog", () => {
  test("registers Claude 5 models with exact metadata", () => {
    const sonnet = __testing.models.find((model) => model.id === "anthropic.claude-sonnet-5");
    const opus = __testing.models.find((model) => model.id === "anthropic.claude-opus-5");

    assert.deepEqual(sonnet, {
      id: "anthropic.claude-sonnet-5",
      name: "Claude Sonnet 5 (Bedrock Mantle)",
      api: "anthropic-messages",
      cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      thinkingLevelMap: { xhigh: "xhigh", max: "max" },
      compat: {
        forceAdaptiveThinking: true,
        supportsTemperature: true,
        supportsEagerToolInputStreaming: true,
        supportsLongCacheRetention: true,
        supportsCacheControlOnTools: true,
        supportsStrictTools: false,
        supportsToolReferences: false,
        sendSessionAffinityHeaders: false,
        allowEmptySignature: false,
      },
    });

    assert.deepEqual(opus, {
      id: "anthropic.claude-opus-5",
      name: "Claude Opus 5 (Bedrock Mantle)",
      api: "anthropic-messages",
      cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      thinkingLevelMap: { xhigh: "xhigh", max: "max" },
      compat: {
        forceAdaptiveThinking: true,
        supportsTemperature: false,
        supportsEagerToolInputStreaming: true,
        supportsLongCacheRetention: true,
        supportsCacheControlOnTools: true,
        supportsStrictTools: false,
        supportsToolReferences: false,
        sendSessionAffinityHeaders: false,
        allowEmptySignature: false,
      },
    });
  });

  test("preserves the existing GPT catalog", () => {
    assert.deepEqual(
      __testing.models.filter((model) => model.api === "openai-responses").map((model) => model.id),
      [
        "openai.gpt-5.6-sol",
        "openai.gpt-5.6-terra",
        "openai.gpt-5.6-luna",
        "openai.gpt-5.5",
      ],
    );
  });
});
```

- [ ] **Step 2: Add failing Claude routing tests**

Add these cases to the existing `resolveEndpoint` suite:

```ts
test("uses a supported Claude Mantle region", () => {
  clearRoutingEnv();
  process.env.AWS_REGION = "eu-west-1";
  assert.deepEqual(__testing.resolveEndpoint("anthropic.claude-sonnet-5"), {
    host: "bedrock-mantle.eu-west-1.api.aws",
    region: "eu-west-1",
  });
});

test("falls Claude back to us-east-1 from an unsupported region", () => {
  clearRoutingEnv();
  process.env.AWS_REGION = "us-east-2";
  assert.deepEqual(__testing.resolveEndpoint("anthropic.claude-opus-5"), {
    host: "bedrock-mantle.us-east-1.api.aws",
    region: "us-east-1",
  });
});

test("lets a standard host override bypass Claude region clamping", () => {
  clearRoutingEnv();
  process.env.PI_BEDROCK_MANTLE_HOST = "bedrock-mantle.us-east-2.api.aws";
  assert.deepEqual(__testing.resolveEndpoint("anthropic.claude-opus-5"), {
    host: "bedrock-mantle.us-east-2.api.aws",
    region: "us-east-2",
  });
});
```

- [ ] **Step 3: Add the compile-time type fixture**

Create `test/bedrock-mantle.types.ts`:

```ts
import type { MantleModel } from "../extensions/bedrock-mantle.ts";

type Assert<T extends true> = T;
type OpenAIModel = Extract<MantleModel, { api: "openai-responses" }>;
type AnthropicModel = Extract<MantleModel, { api: "anthropic-messages" }>;

type OpenAIRejectsAnthropicCompat = Assert<
  "forceAdaptiveThinking" extends keyof OpenAIModel["compat"] ? false : true
>;
type AnthropicRejectsOpenAICompat = Assert<
  "supportsExplicitPromptCacheMode" extends keyof AnthropicModel["compat"] ? false : true
>;

export type CatalogTypeAssertions =
  | OpenAIRejectsAnthropicCompat
  | AnthropicRejectsOpenAICompat;
```

- [ ] **Step 4: Run tests and typecheck to verify failure**

Run:

```bash
npm test
npm run check
```

Expected:
- `npm test` fails because `__testing.models` does not exist.
- `npm run check` fails because `MantleModel` is not exported and `models` is absent.

- [ ] **Step 5: Implement the discriminated model types**

Add pi-ai compatibility types and replace the current `MantleModel` interface:

```ts
import type {
  AnthropicMessagesCompat,
  OpenAIResponsesCompat,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";

interface MantleModelBase {
  id: string;
  name: string;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  thinkingLevelMap: ThinkingLevelMap;
}

interface OpenAIMantleModel extends MantleModelBase {
  api: "openai-responses";
  compat: OpenAIResponsesCompat;
}

interface AnthropicMantleModel extends MantleModelBase {
  api: "anthropic-messages";
  compat: AnthropicMessagesCompat;
}

export type MantleModel = OpenAIMantleModel | AnthropicMantleModel;
```

Move the current registration-level OpenAI compatibility object into a typed constant, then define all six catalog entries explicitly:

```ts
const OPENAI_COMPAT = {
  supportsStrictMode: true,
  supportsExplicitPromptCacheMode: false,
  supportsLongCacheRetention: false,
} as const satisfies OpenAIResponsesCompat;

const MODELS = [
  {
    id: "openai.gpt-5.6-sol",
    name: "GPT-5.6 Sol (Bedrock Mantle)",
    api: "openai-responses",
    cost: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
    contextWindow: 272_000,
    maxTokens: 128_000,
    thinkingLevelMap: { ...GPT_5_6_THINKING },
    compat: { ...OPENAI_COMPAT },
  },
  {
    id: "openai.gpt-5.6-terra",
    name: "GPT-5.6 Terra (Bedrock Mantle)",
    api: "openai-responses",
    cost: { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 3.125 },
    contextWindow: 272_000,
    maxTokens: 128_000,
    thinkingLevelMap: { ...GPT_5_6_THINKING },
    compat: { ...OPENAI_COMPAT },
  },
  {
    id: "openai.gpt-5.6-luna",
    name: "GPT-5.6 Luna (Bedrock Mantle)",
    api: "openai-responses",
    cost: { input: 1, output: 6, cacheRead: 0.1, cacheWrite: 1.25 },
    contextWindow: 272_000,
    maxTokens: 128_000,
    thinkingLevelMap: { ...GPT_5_6_THINKING },
    compat: { ...OPENAI_COMPAT },
  },
  {
    id: "openai.gpt-5.5",
    name: "GPT-5.5 (Bedrock Mantle)",
    api: "openai-responses",
    cost: { input: 5.5, output: 33, cacheRead: 0.55, cacheWrite: 0 },
    contextWindow: 272_000,
    maxTokens: 128_000,
    thinkingLevelMap: { ...GPT_5_5_THINKING },
    compat: { ...OPENAI_COMPAT },
  },
  {
    id: "anthropic.claude-sonnet-5",
    name: "Claude Sonnet 5 (Bedrock Mantle)",
    api: "anthropic-messages",
    cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    thinkingLevelMap: { xhigh: "xhigh", max: "max" },
    compat: {
      forceAdaptiveThinking: true,
      supportsTemperature: true,
      supportsEagerToolInputStreaming: true,
      supportsLongCacheRetention: true,
      supportsCacheControlOnTools: true,
      supportsStrictTools: false,
      supportsToolReferences: false,
      sendSessionAffinityHeaders: false,
      allowEmptySignature: false,
    },
  },
  {
    id: "anthropic.claude-opus-5",
    name: "Claude Opus 5 (Bedrock Mantle)",
    api: "anthropic-messages",
    cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    thinkingLevelMap: { xhigh: "xhigh", max: "max" },
    compat: {
      forceAdaptiveThinking: true,
      supportsTemperature: false,
      supportsEagerToolInputStreaming: true,
      supportsLongCacheRetention: true,
      supportsCacheControlOnTools: true,
      supportsStrictTools: false,
      supportsToolReferences: false,
      sendSessionAffinityHeaders: false,
      allowEmptySignature: false,
    },
  },
] as const satisfies readonly MantleModel[];
```

- [ ] **Step 6: Add Claude region lists and test export**

Extend `MODEL_REGIONS`:

```ts
"anthropic.claude-sonnet-5": ["us-east-1", "eu-north-1", "eu-west-1"],
"anthropic.claude-opus-5": ["us-east-1", "eu-north-1", "eu-west-1"],
```

Add the catalog to the existing test surface:

```ts
export const __testing = {
  authHeaders,
  models: MODELS,
  normalizeBody,
  regionFromMantleHost,
  resolveEndpoint,
};
```

- [ ] **Step 7: Run focused and full verification**

Run:

```bash
node --experimental-strip-types --test --test-name-pattern="model catalog|resolveEndpoint" test/bedrock-mantle.test.ts
npm run validate
```

Expected: the focused tests pass, all existing tests remain green, and both compile-time key-separation assertions typecheck.

- [ ] **Step 8: Commit Task 1**

```bash
git add extensions/bedrock-mantle.ts test/bedrock-mantle.test.ts test/bedrock-mantle.types.ts
git commit -m "feat: add typed Claude 5 Mantle catalog"
```

---

### Task 2: Classify Exact Protocol Paths and Preserve Anthropic Bodies

**Files:**
- Modify: `extensions/bedrock-mantle.ts:55,257-268,307-318`
- Modify: `test/bedrock-mantle.test.ts:106-139`

**Interfaces:**
- Consumes: `MantleModel["api"]` from Task 1.
- Produces: `type MantleProtocol = "openai" | "anthropic"`.
- Produces: `classifyUpstreamTarget(target): { protocol; pathname } | undefined`.
- Changes: `normalizeBody(protocol, raw)` preserves Anthropic bytes and normalizes only OpenAI.
- Produces constants used later by proxy forwarding and diagnostics.

- [ ] **Step 1: Add failing exact-path classification tests**

Add:

```ts
describe("classifyUpstreamTarget", () => {
  test("accepts only the two inference paths", () => {
    assert.deepEqual(__testing.classifyUpstreamTarget("/openai/v1/responses"), {
      protocol: "openai",
      pathname: "/openai/v1/responses",
    });
    assert.deepEqual(__testing.classifyUpstreamTarget("/anthropic/v1/messages"), {
      protocol: "anthropic",
      pathname: "/anthropic/v1/messages",
    });
  });

  test("rejects other paths and query strings", () => {
    for (const target of [
      "/openai/v1",
      "/openai/v1/responses/",
      "/openai/v1/responses?",
      "/openai/v1/responses?store=false",
      "/anthropic/v1/messages/",
      "/anthropic/v1/messages?beta=1",
      "/anthropic/v1/count_tokens",
      "/v1/models",
    ]) {
      assert.equal(__testing.classifyUpstreamTarget(target), undefined, target);
    }
  });
});
```

- [ ] **Step 2: Update normalization tests to require protocol-specific behavior**

Change the existing OpenAI call to:

```ts
const result = __testing.normalizeBody("openai", Buffer.from(JSON.stringify({
  model: "openai.gpt-5.6-sol",
  input: [{ role: "user", content: "hello" }],
  stream: true,
  store: false,
  prompt_cache_key: "session",
  prompt_cache_retention: "24h",
  prompt_cache_options: { mode: "explicit" },
  service_tier: "priority",
})));
```

Add Anthropic byte preservation:

```ts
test("extracts the Anthropic model without changing request bytes", () => {
  const body = Buffer.from(`{
    "model": "anthropic.claude-opus-5",
    "thinking": {"type": "adaptive"},
    "output_config": {"effort": "xhigh"},
    "service_tier": "standard",
    "messages": [{"role": "user", "content": [{"type": "text", "text": "hello", "cache_control": {"type": "ephemeral", "ttl": "1h"}}]}],
    "tools": [{"name": "noop", "eager_input_streaming": true, "cache_control": {"type": "ephemeral"}}]
  }`);

  const result = __testing.normalizeBody("anthropic", body);
  assert.equal(result.modelId, "anthropic.claude-opus-5");
  assert.equal(result.body, body);
});
```

Update the non-JSON test to run both protocols and require object identity.

- [ ] **Step 3: Run focused tests to verify failure**

Run:

```bash
node --experimental-strip-types --test --test-name-pattern="classifyUpstreamTarget|normalizeBody" test/bedrock-mantle.test.ts
```

Expected: failure because the classifier is absent and `normalizeBody` has the old one-argument signature.

- [ ] **Step 4: Implement exact target classification**

Replace the single prefix constant with:

```ts
const UPSTREAM_PATHS = {
  openai: "/openai/v1/responses",
  anthropic: "/anthropic/v1/messages",
} as const;

type MantleProtocol = keyof typeof UPSTREAM_PATHS;

function classifyUpstreamTarget(
  target: string,
): { protocol: MantleProtocol; pathname: string } | undefined {
  if (target === UPSTREAM_PATHS.openai) {
    return { protocol: "openai", pathname: UPSTREAM_PATHS.openai };
  }
  if (target === UPSTREAM_PATHS.anthropic) {
    return { protocol: "anthropic", pathname: UPSTREAM_PATHS.anthropic };
  }
  return undefined;
}
```

- [ ] **Step 5: Implement protocol-aware normalization**

Refactor the helper:

```ts
function normalizeBody(
  protocol: MantleProtocol,
  raw: Buffer,
): { body: Buffer; modelId?: string } {
  if (raw.length === 0) return { body: raw };
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    return { body: raw };
  }
  const modelId = typeof parsed.model === "string" ? parsed.model : undefined;
  if (protocol === "anthropic") return { body: raw, modelId };
  for (const field of UNSUPPORTED_BODY_FIELDS) delete parsed[field];
  return { body: Buffer.from(JSON.stringify(parsed), "utf8"), modelId };
}
```

Update `handleRequest` to classify the token-stripped target before body normalization. If classification fails, return 404. Pass the classifier's `protocol` into `normalizeBody` and use `pathname` when constructing the upstream URL.

- [ ] **Step 6: Export helpers and verify**

Add `classifyUpstreamTarget` to `__testing`, then run:

```bash
npm run validate
```

Expected: all old GPT normalization assertions and all new protocol tests pass.

- [ ] **Step 7: Commit Task 2**

```bash
git add extensions/bedrock-mantle.ts test/bedrock-mantle.test.ts
git commit -m "feat: classify Mantle protocols and preserve Anthropic bodies"
```

---

### Task 3: Make Header Sanitization and Authentication Protocol-Aware

**Files:**
- Modify: `extensions/bedrock-mantle.ts:143-175,270-301,321-328`
- Modify: `test/bedrock-mantle.test.ts:69-104`

**Interfaces:**
- Consumes: `MantleProtocol` from Task 2.
- Produces: `sanitizeRequestHeaders(incoming)` as the single credential/stale-signature stripping boundary.
- Changes: `authHeaders(protocol, url, body, region, incoming)`.
- Guarantees: caller placeholders cannot survive to API-key or SigV4 upstream requests.

- [ ] **Step 1: Replace the existing API-key test with two failing protocol cases**

Add:

```ts
test("uses bearer auth for OpenAI and removes placeholder credentials", async () => {
  clearRoutingEnv();
  process.env.AWS_BEARER_TOKEN_BEDROCK = "test-bedrock-key";
  const headers = await __testing.authHeaders(
    "openai",
    new URL("https://bedrock-mantle.us-east-1.api.aws/openai/v1/responses"),
    Buffer.from("{}"),
    "us-east-1",
    {
      authorization: "Bearer aws-sigv4",
      "x-api-key": "aws-sigv4",
      "content-type": "application/json",
    },
  );
  assert.equal(headers.authorization, "Bearer test-bedrock-key");
  assert.equal(headers["x-api-key"], undefined);
});

test("uses x-api-key auth for Anthropic and removes placeholder credentials", async () => {
  clearRoutingEnv();
  process.env.AWS_BEARER_TOKEN_BEDROCK = "test-bedrock-key";
  const headers = await __testing.authHeaders(
    "anthropic",
    new URL("https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages"),
    Buffer.from("{}"),
    "us-east-1",
    {
      authorization: "Bearer aws-sigv4",
      "x-api-key": "aws-sigv4",
      "anthropic-version": "2023-06-01",
    },
  );
  assert.equal(headers.authorization, undefined);
  assert.equal(headers["x-api-key"], "test-bedrock-key");
  assert.equal(headers["anthropic-version"], "2023-06-01");
});
```

- [ ] **Step 2: Add failing sanitizer and Anthropic SigV4 tests**

Add a direct sanitizer table test covering `authorization`, `x-api-key`, `host`, `connection`, `content-length`, `transfer-encoding`, and all three stale `x-amz-*` signing headers. Update the existing SigV4 test to call:

```ts
const headers = await __testing.authHeaders(
  "anthropic",
  new URL("https://bedrock-mantle.us-west-2.api.aws/anthropic/v1/messages"),
  Buffer.from("{}"),
  "us-west-2",
  {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
    authorization: "placeholder",
    "x-api-key": "placeholder",
  },
);
assert.match(
  headers.authorization,
  /Credential=AKIDEXAMPLE\/\d{8}\/us-west-2\/bedrock-mantle\/aws4_request/,
);
assert.equal(headers["x-api-key"], undefined);
assert.equal(headers["anthropic-version"], "2023-06-01");
```

- [ ] **Step 3: Run focused tests to verify failure**

Run:

```bash
node --experimental-strip-types --test --test-name-pattern="authHeaders|sanitizeRequestHeaders" test/bedrock-mantle.test.ts
```

Expected: failures because authentication is not protocol-aware, `x-api-key` is not stripped, and the sanitizer is not exported.

- [ ] **Step 4: Implement centralized request-header sanitization**

Add `"x-api-key"` to `STRIPPED_REQUEST_HEADERS` and add:

```ts
type RequestHeaderValues = Record<string, string | string[] | undefined>;

function sanitizeRequestHeaders(incoming: RequestHeaderValues): Record<string, string> {
  const forwarded: Record<string, string> = {};
  for (const [name, value] of Object.entries(incoming)) {
    const lower = name.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(lower) || value === undefined) continue;
    forwarded[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  return forwarded;
}
```

Delete the duplicate header loop from `handleRequest`. Pass `{ ...req.headers, "content-type": "application/json" }` to `authHeaders`; `authHeaders` is the only code path that calls `sanitizeRequestHeaders`.

- [ ] **Step 5: Implement protocol-specific API-key headers**

Replace `authHeaders` with the complete protocol-aware version:

```ts
async function authHeaders(
  protocol: MantleProtocol,
  url: URL,
  body: Buffer,
  region: string,
  incoming: RequestHeaderValues,
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    ...sanitizeRequestHeaders(incoming),
    host: url.host,
  };
  const token = bearerToken();
  if (token) {
    return protocol === "anthropic"
      ? { ...headers, "x-api-key": token }
      : { ...headers, authorization: `Bearer ${token}` };
  }

  try {
    const signed = await getSigner(region).sign({
      method: "POST",
      protocol: url.protocol,
      hostname: url.hostname,
      ...(url.port ? { port: Number(url.port) } : {}),
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      headers,
      body,
    });
    return signed.headers as Record<string, string>;
  } catch (cause) {
    throw new Error(
      "Could not resolve AWS credentials for Bedrock Mantle. Log in to your AWS profile " +
        "(AWS_PROFILE / aws sso login), export static credentials, or set AWS_BEARER_TOKEN_BEDROCK. " +
        `Cause: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}
```

Update `handleRequest` to pass `protocol` and `{ ...req.headers, "content-type": "application/json" }`. The sanitizer runs inside `authHeaders`, so `content-type` survives while placeholder credentials and stale signing headers do not.

- [ ] **Step 6: Export the sanitizer and run full verification**

Add `sanitizeRequestHeaders` to `__testing`, then run:

```bash
npm run validate
```

Expected: both API-key modes and Anthropic SigV4 pass; all existing OpenAI auth behavior stays green.

- [ ] **Step 7: Commit Task 3**

```bash
git add extensions/bedrock-mantle.ts test/bedrock-mantle.test.ts
git commit -m "feat: authenticate Mantle requests by protocol"
```

---

### Task 4: Build and Integration-Test the Dual-Protocol Proxy

**Files:**
- Modify: `extensions/bedrock-mantle.ts:238-397`
- Modify: `test/bedrock-mantle.test.ts`

**Interfaces:**
- Consumes: exact classifier, protocol normalization, sanitizer, and authentication from Tasks 2-3.
- Produces: `ProxyHandle { openAIBaseUrl; anthropicBaseUrl; close() }`.
- Produces: `startProxy({ transport?, token? })` testable without external network access.
- Keeps: one loopback server, one random token, upstream abort propagation, response streaming, and stripped response headers.

- [ ] **Step 1: Add the integration-test capture transport**

Add this helper near the test imports:

```ts
interface CapturedRequest {
  url: URL;
  method: string;
  headers: Headers;
  body: Buffer;
}

function capturingTransport(calls: CapturedRequest[]): typeof fetch {
  return (async (input, init) => {
    calls.push({
      url: new URL(String(input)),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: Buffer.from(init?.body as Uint8Array),
    });
    return new Response(JSON.stringify({ forwarded: calls.length }), {
      status: 202,
      headers: { "content-type": "application/json", "x-upstream-test": "yes" },
    });
  }) as typeof fetch;
}
```

- [ ] **Step 2: Add a failing dual-protocol forwarding test**

Add:

```ts
describe("signing proxy", () => {
  test("forwards both protocols with exact paths, bodies, auth, and responses", async () => {
    clearRoutingEnv();
    process.env.AWS_BEARER_TOKEN_BEDROCK = "test-bedrock-key";
    const calls: CapturedRequest[] = [];
    const proxy = await __testing.startProxy({
      token: "fixed-test-token",
      transport: capturingTransport(calls),
    });

    try {
      const openAIResponse = await fetch(`${proxy.openAIBaseUrl}/responses`, {
        method: "POST",
        headers: {
          authorization: "Bearer aws-sigv4",
          "content-type": "application/json",
          "x-api-key": "placeholder",
        },
        body: JSON.stringify({ model: "openai.gpt-5.6-sol", input: "hello", store: false }),
      });

      const anthropicBody = Buffer.from(`{ "model": "anthropic.claude-opus-5", "max_tokens": 16, "messages": [{"role":"user","content":"hello"}] }`);
      const anthropicResponse = await fetch(`${proxy.anthropicBaseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          authorization: "Bearer aws-sigv4",
          "x-api-key": "aws-sigv4",
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: anthropicBody,
      });

      assert.equal(openAIResponse.status, 202);
      assert.equal(openAIResponse.headers.get("x-upstream-test"), "yes");
      assert.deepEqual(await openAIResponse.json(), { forwarded: 1 });
      assert.equal(anthropicResponse.status, 202);
      assert.deepEqual(await anthropicResponse.json(), { forwarded: 2 });

      assert.equal(calls[0].url.pathname, "/openai/v1/responses");
      assert.deepEqual(JSON.parse(calls[0].body.toString("utf8")), {
        model: "openai.gpt-5.6-sol",
        input: "hello",
      });
      assert.equal(calls[0].headers.get("authorization"), "Bearer test-bedrock-key");
      assert.equal(calls[0].headers.get("x-api-key"), null);

      assert.equal(calls[1].url.pathname, "/anthropic/v1/messages");
      assert.equal(calls[1].body.equals(anthropicBody), true);
      assert.equal(calls[1].headers.get("authorization"), null);
      assert.equal(calls[1].headers.get("x-api-key"), "test-bedrock-key");
      assert.equal(calls[1].headers.get("anthropic-version"), "2023-06-01");
    } finally {
      proxy.close();
    }
  });
});
```

- [ ] **Step 3: Add local proxy boundary tests**

In the same suite, start a proxy with the capture transport and assert:

```ts
assert.equal((await fetch(proxy.openAIBaseUrl.replace("fixed-test-token", "wrong-token") + "/responses", {
  method: "POST",
  body: "{}",
})).status, 403);
assert.equal((await fetch(proxy.anthropicBaseUrl + "/v1/count_tokens", {
  method: "POST",
  body: "{}",
})).status, 404);
assert.equal((await fetch(proxy.openAIBaseUrl + "/responses?store=false", {
  method: "POST",
  body: "{}",
})).status, 404);
assert.equal((await fetch(proxy.openAIBaseUrl + "/responses", { method: "GET" })).status, 405);
assert.equal(calls.length, 0);
```

Use `try/finally` and `proxy.close()` in this test too.

- [ ] **Step 4: Run focused tests to verify failure**

Run:

```bash
node --experimental-strip-types --test --test-name-pattern="signing proxy" test/bedrock-mantle.test.ts
```

Expected: failure because `startProxy` is not exported, the handle has only `baseUrl`, and the proxy cannot inject a transport.

- [ ] **Step 5: Refactor proxy interfaces and transport injection**

Replace the handle and add options:

```ts
interface ProxyHandle {
  openAIBaseUrl: string;
  anthropicBaseUrl: string;
  close(): void;
}

interface StartProxyOptions {
  transport?: typeof fetch;
  token?: string;
}
```

Change `handleRequest` to receive `transport: typeof fetch` and replace its upstream `fetch(url, ...)` call with `transport(url, ...)`.

Replace startup with the complete injectable implementation:

```ts
async function startProxy(options: StartProxyOptions = {}): Promise<ProxyHandle> {
  const token = options.token ?? randomBytes(16).toString("hex");
  const transport = options.transport ?? fetch;
  const server: Server = createServer((req, res) => {
    handleRequest(token, transport, req, res).catch((error) => {
      if (!res.headersSent) {
        sendError(res, 500, error instanceof Error ? error.message : String(error));
      } else {
        res.destroy();
      }
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = 60_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  server.unref();

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Bedrock Mantle proxy failed to bind a port");
  }

  const localRoot = `http://127.0.0.1:${address.port}/${token}`;
  return {
    openAIBaseUrl: `${localRoot}/openai/v1`,
    anthropicBaseUrl: `${localRoot}/anthropic`,
    close: () => server.close(),
  };
}
```

- [ ] **Step 6: Ensure handler flow uses the exact classifier**

The handler order must be:

```ts
if (!requestPath.startsWith(`/${token}/`)) return sendError(res, 403, "Invalid proxy token");
const forwardTarget = requestPath.slice(token.length + 1);
const classified = classifyUpstreamTarget(forwardTarget);
if (!classified) return sendError(res, 404, `Unsupported path ${forwardTarget}`);
if (req.method !== "POST") return sendError(res, 405, `Unsupported method ${req.method}`);
const raw = await readBody(req);
const { body, modelId } = normalizeBody(classified.protocol, raw);
const { host, region } = resolveEndpoint(modelId ?? "");
const url = new URL(`https://${host}${classified.pathname}`);
```

Pass `classified.protocol` to `authHeaders`. Preserve disconnect abort handling and response streaming.

- [ ] **Step 7: Export the test-only factory and verify**

Add `startProxy` to `__testing`, then run:

```bash
npm run validate
```

Expected: all proxy integration tests pass without resolving AWS credentials or reaching an external endpoint.

- [ ] **Step 8: Commit Task 4**

```bash
git add extensions/bedrock-mantle.ts test/bedrock-mantle.test.ts
git commit -m "test: cover dual-protocol Mantle proxy forwarding"
```

---

### Task 5: Register Mixed-Protocol Models and Report Complete Diagnostics

**Files:**
- Modify: `extensions/bedrock-mantle.ts:404-467`
- Modify: `test/bedrock-mantle.test.ts`

**Interfaces:**
- Consumes: `MODELS` and dual `ProxyHandle` from Tasks 1 and 4.
- Produces: one legacy provider config with OpenAI defaults and Anthropic model-level overrides.
- Produces: `/mantle` output containing both local proxy base URLs and complete upstream request URLs.
- Preserves: provider-scoped overflow normalization and shutdown cleanup.

- [ ] **Step 1: Add a minimal ExtensionAPI test double**

Import the default extension and provider types:

```ts
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import bedrockMantleExtension, { __testing } from "../extensions/bedrock-mantle.ts";
```

Add:

```ts
interface CapturedExtension {
  provider?: { id: string; config: ProviderConfig };
  command?: { handler: (args: string, ctx: unknown) => Promise<void> | void };
  shutdown?: () => Promise<void> | void;
}

function extensionDouble(captured: CapturedExtension): ExtensionAPI {
  return {
    registerProvider(id: string, config: ProviderConfig) {
      captured.provider = { id, config };
    },
    registerCommand(_name: string, command: CapturedExtension["command"]) {
      captured.command = command;
    },
    on(name: string, handler: (...args: unknown[]) => unknown) {
      if (name === "session_shutdown") captured.shutdown = () => handler({ reason: "quit" }, {});
    },
  } as unknown as ExtensionAPI;
}
```

If TypeScript reports the command handler shape is narrower than the test interface, define `CapturedCommand` from `Parameters<ExtensionAPI["registerCommand"]>[1]` instead of weakening the production type.

- [ ] **Step 2: Add a failing provider-registration test**

Add:

```ts
describe("provider registration", () => {
  test("registers GPT and Claude models with their native APIs and base URLs", async () => {
    const captured: CapturedExtension = {};
    await bedrockMantleExtension(extensionDouble(captured));
    try {
      assert.equal(captured.provider?.id, "amazon-bedrock-mantle");
      const config = captured.provider!.config;
      assert.equal(config.api, "openai-responses");
      assert.match(config.baseUrl!, /\/openai\/v1$/);

      const gpt = config.models!.find((model) => model.id === "openai.gpt-5.6-sol")!;
      const sonnet = config.models!.find((model) => model.id === "anthropic.claude-sonnet-5")!;
      const opus = config.models!.find((model) => model.id === "anthropic.claude-opus-5")!;

      assert.equal(gpt.api, undefined);
      assert.equal(gpt.baseUrl, undefined);
      assert.equal(gpt.api ?? config.api, "openai-responses");
      assert.equal(gpt.baseUrl ?? config.baseUrl, config.baseUrl);
      assert.equal(sonnet.api, "anthropic-messages");
      assert.match(sonnet.baseUrl!, /\/anthropic$/);
      assert.equal(opus.api, "anthropic-messages");
      assert.deepEqual(opus.compat, __testing.models.find((model) => model.id === opus.id)!.compat);
    } finally {
      await captured.shutdown?.();
    }
  });
});
```

- [ ] **Step 3: Add a failing diagnostics test**

Within the same setup, capture notifications and invoke the command handler:

```ts
const notifications: string[] = [];
await captured.command!.handler("", {
  ui: {
    notify(message: string) {
      notifications.push(message);
    },
  },
} as never);

const output = notifications.join("\n");
assert.match(output, /proxy openai: http:\/\/127\.0\.0\.1:\d+\/.+\/openai\/v1/);
assert.match(output, /proxy anthropic: http:\/\/127\.0\.0\.1:\d+\/.+\/anthropic/);
assert.match(output, /openai\.gpt-5\.6-sol: us-east-2 -> https:\/\/bedrock-mantle\.us-east-2\.api\.aws\/openai\/v1\/responses/);
assert.match(output, /anthropic\.claude-sonnet-5: us-east-1 -> https:\/\/bedrock-mantle\.us-east-1\.api\.aws\/anthropic\/v1\/messages/);
```

Call `clearRoutingEnv()` before registration so diagnostics use deterministic defaults.

- [ ] **Step 4: Run focused tests to verify failure**

Run:

```bash
node --experimental-strip-types --test --test-name-pattern="provider registration" test/bedrock-mantle.test.ts
```

Expected: failure because registration still expects `proxy.baseUrl`, Claude models lack model-level overrides, and diagnostics show only `/openai/v1`.

- [ ] **Step 5: Map the discriminated catalog into provider models**

Change registration to:

```ts
pi.registerProvider(PROVIDER_ID, {
  name: "Amazon Bedrock Mantle",
  baseUrl: proxy.openAIBaseUrl,
  apiKey: "aws-sigv4",
  api: "openai-responses",
  models: MODELS.map((model) => ({
    id: model.id,
    name: model.name,
    ...(model.api === "anthropic-messages"
      ? { api: model.api, baseUrl: proxy.anthropicBaseUrl }
      : {}),
    reasoning: true,
    input: ["text", "image"] as ("text" | "image")[],
    cost: model.cost,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    thinkingLevelMap: model.thinkingLevelMap,
    compat: model.compat,
  })),
});
```

All six models support text and image input and reasoning. Do not add `api` or `baseUrl` to GPT provider-model entries; they inherit provider-level `openai-responses` and `proxy.openAIBaseUrl`. Claude entries override both values.

- [ ] **Step 6: Update diagnostics to complete paths**

Build lines as:

```ts
const lines = [
  `auth: ${bearerToken() ? "API key (AWS_BEARER_TOKEN_BEDROCK)" : `SigV4 (${profile ? `profile ${profile}` : "default credential chain"})`}`,
  `proxy openai: ${proxy.openAIBaseUrl}`,
  `proxy anthropic: ${proxy.anthropicBaseUrl}`,
];
for (const model of MODELS) {
  const { host, region } = resolveEndpoint(model.id);
  const path = model.api === "anthropic-messages"
    ? UPSTREAM_PATHS.anthropic
    : UPSTREAM_PATHS.openai;
  lines.push(`${model.id}: ${region} -> https://${host}${path}`);
}
```

Keep the command network-free and credential-resolution-free.

- [ ] **Step 7: Preserve overflow and shutdown behavior**

Keep the existing `message_end` handler unchanged except for surrounding line movement. Keep:

```ts
pi.on("session_shutdown", () => {
  proxy.close();
});
```

Run:

```bash
npm run validate
```

Expected: provider registration and diagnostics tests pass, and existing overflow code typechecks unchanged.

- [ ] **Step 8: Commit Task 5**

```bash
git add extensions/bedrock-mantle.ts test/bedrock-mantle.test.ts
git commit -m "test: verify Mantle registration and diagnostics"
```

---

### Task 6: Update Package Metadata and User Documentation

**Files:**
- Modify: `README.md:1-116`
- Modify: `package.json:5-24`
- Modify: `package-lock.json:1-30`

**Interfaces:**
- Consumes: final model IDs, paths, region rules, auth behavior, compatibility flags, and commands from Tasks 1-5.
- Produces: installable package metadata requiring pi 0.82.1 or newer.

- [ ] **Step 1: Update package metadata**

Change `package.json` to:

```json
"description": "pi provider extension for Amazon Bedrock Mantle — OpenAI Responses and Anthropic Messages",
```

and:

```json
"peerDependencies": {
  "@earendil-works/pi-ai": ">=0.82.1",
  "@earendil-works/pi-coding-agent": ">=0.82.1"
}
```

- [ ] **Step 2: Synchronize the lockfile**

Run:

```bash
npm install --package-lock-only
```

Expected: only root package metadata and any npm-required lock metadata change; no runtime dependency is added.

- [ ] **Step 3: Rewrite the README introduction and examples**

State that the provider supports:

```text
OpenAI Responses:
  openai.gpt-5.5
  openai.gpt-5.6-sol
  openai.gpt-5.6-terra
  openai.gpt-5.6-luna

Anthropic Messages:
  anthropic.claude-sonnet-5
  anthropic.claude-opus-5
```

Add these commands:

```bash
pi --provider amazon-bedrock-mantle --model openai.gpt-5.6-terra
pi --provider amazon-bedrock-mantle --model anthropic.claude-sonnet-5 --thinking high
pi --provider amazon-bedrock-mantle --model anthropic.claude-opus-5 --thinking xhigh
```

State that pi 0.82.1 is the minimum tested version.

- [ ] **Step 4: Replace the model table with exact protocol and region data**

Document:

```markdown
| Model | Protocol | Regions | Context | Max out | $/Mtok in | $/Mtok out |
|---|---|---|---:|---:|---:|---:|
| `openai.gpt-5.6-sol` | Responses | us-east-2, us-east-1 | 272K | 128K | 5.00 | 30.00 |
| `openai.gpt-5.6-terra` | Responses | us-east-2, us-east-1, us-west-2 | 272K | 128K | 2.50 | 15.00 |
| `openai.gpt-5.6-luna` | Responses | us-east-2, us-east-1, us-west-2 | 272K | 128K | 1.00 | 6.00 |
| `openai.gpt-5.5` | Responses | us-east-2, us-east-1 | 272K | 128K | 5.50 | 33.00 |
| `anthropic.claude-sonnet-5` | Messages | us-east-1, eu-north-1, eu-west-1 | 1M | 128K | 2.00 | 10.00 |
| `anthropic.claude-opus-5` | Messages | us-east-1, eu-north-1, eu-west-1 | 1M | 128K | 5.00 | 25.00 |
```

Note that Sonnet's $2/$10 rate is introductory and time-sensitive. Explain that pi stores one static rate set per model and does not vary displayed cost by selected region.

- [ ] **Step 5: Document protocol behavior and limitations**

Update Auth, Environment, and How It Works to say:

- OpenAI requests go to `https://bedrock-mantle.<region>.api.aws/openai/v1/responses`.
- Claude requests go to `https://bedrock-mantle.<region>.api.aws/anthropic/v1/messages`.
- `AWS_BEARER_TOKEN_BEDROCK` becomes bearer auth for OpenAI and `x-api-key` for Anthropic.
- SigV4 uses service `bedrock-mantle` for both.
- Claude falls back to `us-east-1` from unsupported requested regions.
- `PI_BEDROCK_MANTLE_HOST` bypasses region clamping intentionally.
- Both Claude models use adaptive thinking, eager tool input streaming, and 5-minute/1-hour prompt caching on system, messages, and tools.
- Strict structured tools and native deferred tool references are disabled; pi uses its safe normal-tool fallback.
- Mantle Messages rejects `output_config.format`, so structured outputs are out of scope.

Do not add manual verification claims in this task.

- [ ] **Step 6: Run metadata and automated verification**

Run:

```bash
npm run check
npm test
npm run validate
git diff --check
```

Expected: every command exits 0 and the README matches the implemented IDs, paths, and regions.

- [ ] **Step 7: Commit Task 6**

```bash
git add README.md package.json package-lock.json
git commit -m "docs: document Claude 5 Mantle support"
```

---

### Task 7: Run Authenticated AWS Acceptance Checks and Record Results

**Files:**
- Modify: `README.md:107-116` (`## Verified` section; final line range will move after Task 6)

**Interfaces:**
- Consumes: completed provider implementation and an authenticated AWS profile.
- Produces: truthful verification evidence for both Claude models and both auth modes.
- Does not change: production TypeScript or automated tests.

- [ ] **Step 1: Verify the baseline environment**

Run:

```bash
pi --version
aws sts get-caller-identity --output text >/dev/null
npm run validate
```

Expected: pi reports 0.82.1 or newer, AWS identity resolution exits 0, and validation passes.

- [ ] **Step 2: Verify Sonnet streaming, adaptive thinking, and a tool round trip with SigV4**

Run:

```bash
AWS_REGION=us-east-1 pi -p \
  --provider amazon-bedrock-mantle \
  --model anthropic.claude-sonnet-5 \
  --thinking high \
  "Use the bash tool to run printf mantle-sonnet-ok, then report the exact output."
```

Expected: the model calls `bash`, receives `mantle-sonnet-ok`, and reports that exact string without a provider error.

- [ ] **Step 3: Verify Opus streaming, xhigh adaptive thinking, and a tool round trip with SigV4**

Run:

```bash
AWS_REGION=us-east-1 pi -p \
  --provider amazon-bedrock-mantle \
  --model anthropic.claude-opus-5 \
  --thinking xhigh \
  "Use the bash tool to run printf mantle-opus-ok, then report the exact output."
```

Expected: the model calls `bash`, receives `mantle-opus-ok`, and reports that exact string without a provider error.

- [ ] **Step 4: Verify unsupported-region fallback**

Run:

```bash
AWS_REGION=us-east-2 pi -p \
  --provider amazon-bedrock-mantle \
  --model anthropic.claude-sonnet-5 \
  --thinking low \
  "Reply only with fallback-ok"
```

Expected: the request succeeds because routing selects `us-east-1`; `/mantle` diagnostics in an interactive session report `us-east-1` for Sonnet.

- [ ] **Step 5: Verify an explicit standard-host override**

Run:

```bash
AWS_REGION=us-east-2 \
PI_BEDROCK_MANTLE_HOST=bedrock-mantle.us-east-1.api.aws \
pi -p \
  --provider amazon-bedrock-mantle \
  --model anthropic.claude-opus-5 \
  --thinking low \
  "Reply only with override-ok"
```

Expected: the request succeeds and is signed for `us-east-1`, the region encoded in the override host.

- [ ] **Step 6: Verify image input with Sonnet**

Create a deterministic 1×1 PNG and submit it:

```bash
node -e 'require("node:fs").writeFileSync("/tmp/mantle-claude-test.png", Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=", "base64"))'
AWS_REGION=us-east-1 pi -p \
  --provider amazon-bedrock-mantle \
  --model anthropic.claude-sonnet-5 \
  @/tmp/mantle-claude-test.png \
  "Describe the attached image in one short sentence."
```

Expected: Sonnet returns an image description without an unsupported-input or payload error. Remove the temporary file afterward:

```bash
rm -f /tmp/mantle-claude-test.png
```

- [ ] **Step 7: Verify Bedrock API-key authentication for both protocols**

First require an available long-lived key without printing it:

```bash
test -n "${AWS_BEARER_TOKEN_BEDROCK:-}" || {
  echo "AWS_BEARER_TOKEN_BEDROCK is required for the API-key acceptance checks" >&2
  exit 1
}
```

Then run one Claude and one GPT request with AWS credential variables removed from the child process:

```bash
env -u AWS_PROFILE -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN \
  AWS_REGION=us-east-1 \
  pi -p --provider amazon-bedrock-mantle --model anthropic.claude-sonnet-5 \
  --thinking low "Reply only with anthropic-api-key-ok"

env -u AWS_PROFILE -u AWS_ACCESS_KEY_ID -u AWS_SECRET_ACCESS_KEY -u AWS_SESSION_TOKEN \
  AWS_REGION=us-east-2 \
  pi -p --provider amazon-bedrock-mantle --model openai.gpt-5.6-terra \
  --thinking low "Reply only with openai-api-key-ok"
```

Expected: both requests succeed, proving `x-api-key` and bearer authentication respectively. If no long-lived key is available, record this acceptance item as blocked and do not claim API-key verification in README.

- [ ] **Step 8: Update the Verified section with observed facts only**

Add entries for each check that actually passed, including the exact pi version, model, thinking level, auth mode, tool/image behavior, and routing case. Preserve the existing GPT verification entries unless reruns disprove them. Do not list blocked or skipped checks as verified.

- [ ] **Step 9: Run final verification**

Run:

```bash
npm run check
npm test
npm run validate
git diff --check
git status --short
```

Expected: typecheck and tests pass, no whitespace errors appear, and only the intended README verification update is uncommitted.

- [ ] **Step 10: Commit Task 7**

```bash
git add README.md
git commit -m "docs: record Claude 5 AWS verification"
```

---

## Final Review Checklist

- [ ] Confirm `git diff b00f38c..HEAD -- extensions/bedrock-mantle.ts` contains no unrelated refactor.
- [ ] Confirm all six model IDs appear in `pi --list-models amazon-bedrock-mantle`.
- [ ] Confirm no test reaches an external hostname or requires AWS credentials.
- [ ] Confirm OpenAI bodies are normalized and Anthropic bodies retain byte identity.
- [ ] Confirm incoming `authorization` and `x-api-key` placeholders are removed before upstream authentication.
- [ ] Confirm complete upstream paths in `/mantle` match the exact proxy allowlist.
- [ ] Confirm host overrides bypass clamping while ordinary unsupported Claude regions fall back to `us-east-1`.
- [ ] Confirm README pricing and verification statements are dated and do not overclaim skipped checks.
- [ ] Request a final code review before merging.
