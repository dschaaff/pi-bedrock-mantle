import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import bedrockMantleExtension, { __testing } from "../extensions/bedrock-mantle.ts";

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

const ENV_KEYS = [
  "PI_BEDROCK_MANTLE_HOST",
  "PI_BEDROCK_MANTLE_REGION",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
] as const;
const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = originalEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function clearRoutingEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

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
      if (name === "session_shutdown") {
        captured.shutdown = () => {
          handler({ reason: "quit" }, {});
        };
      }
    },
  } as unknown as ExtensionAPI;
}

describe("provider registration", () => {
  test("registers GPT and Claude models with their native APIs and base URLs", async () => {
    clearRoutingEnv();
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

  test("reports local proxy and native upstream paths without resolving credentials", async () => {
    clearRoutingEnv();
    const captured: CapturedExtension = {};
    await bedrockMantleExtension(extensionDouble(captured));
    try {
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
    } finally {
      await captured.shutdown?.();
    }
  });
});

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

describe("resolveEndpoint", () => {
  test("uses the requested region when the model is available there", () => {
    clearRoutingEnv();
    process.env.AWS_REGION = "us-west-2";
    assert.deepEqual(__testing.resolveEndpoint("openai.gpt-5.6-terra"), {
      host: "bedrock-mantle.us-west-2.api.aws",
      region: "us-west-2",
    });
  });

  test("falls back deterministically when the requested region is unsupported", () => {
    clearRoutingEnv();
    process.env.AWS_REGION = "eu-west-1";
    assert.deepEqual(__testing.resolveEndpoint("openai.gpt-5.6-luna"), {
      host: "bedrock-mantle.us-east-2.api.aws",
      region: "us-east-2",
    });
  });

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

  test("signs a standard host override with the region encoded in its hostname", () => {
    clearRoutingEnv();
    process.env.AWS_REGION = "us-east-1";
    process.env.PI_BEDROCK_MANTLE_HOST = "bedrock-mantle.us-west-2.api.aws";
    assert.deepEqual(__testing.resolveEndpoint("openai.gpt-5.6-terra"), {
      host: "bedrock-mantle.us-west-2.api.aws",
      region: "us-west-2",
    });
  });

  test("rejects URL metacharacters and non-host override forms", () => {
    const invalidOverrides = [
      "example.test/path",
      "example.test\\path",
      "user@example.test",
      "example.test?query=1",
      "example.test#fragment",
      "https://example.test/path",
    ];

    for (const override of invalidOverrides) {
      clearRoutingEnv();
      process.env.PI_BEDROCK_MANTLE_HOST = override;
      assert.throws(
        () => __testing.resolveEndpoint("openai.gpt-5.5"),
        /must be a hostname/,
        override,
      );
    }
  });

  test("accepts a private hostname with a numeric port", () => {
    clearRoutingEnv();
    process.env.PI_BEDROCK_MANTLE_HOST = "mantle.internal:8443";
    process.env.AWS_REGION = "us-west-2";
    assert.deepEqual(__testing.resolveEndpoint("openai.gpt-5.6-terra"), {
      host: "mantle.internal:8443",
      region: "us-west-2",
    });
  });
});

describe("sanitizeRequestHeaders", () => {
  test("removes credentials, stale signing headers, and hop-by-hop request headers", () => {
    const headers = __testing.sanitizeRequestHeaders({
      authorization: "Bearer caller-token",
      "x-api-key": "caller-key",
      host: "caller.example",
      connection: "keep-alive",
      "content-length": "42",
      "transfer-encoding": "chunked",
      "x-amz-date": "20260806T000000Z",
      "x-amz-security-token": "caller-session",
      "x-amz-content-sha256": "caller-hash",
      "content-type": "application/json",
      "anthropic-version": ["2023-06-01", "2024-01-01"],
      ignored: undefined,
    });

    assert.deepEqual(headers, {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01, 2024-01-01",
    });
  });
});

describe("authHeaders", () => {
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

  test("signs Anthropic requests with the bedrock-mantle service and endpoint region", async () => {
    clearRoutingEnv();
    delete process.env.AWS_BEARER_TOKEN_BEDROCK;
    delete process.env.AWS_PROFILE;
    process.env.AWS_ACCESS_KEY_ID = "AKIDEXAMPLE";
    process.env.AWS_SECRET_ACCESS_KEY = "secret-example";
    process.env.AWS_SESSION_TOKEN = "session-example";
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
  });
});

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

  test("rejects invalid local proxy requests before reaching the upstream", async () => {
    clearRoutingEnv();
    process.env.AWS_BEARER_TOKEN_BEDROCK = "test-bedrock-key";
    const calls: CapturedRequest[] = [];
    const proxy = await __testing.startProxy({
      token: "fixed-test-token",
      transport: capturingTransport(calls),
    });

    try {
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
    } finally {
      proxy.close();
    }
  });

  test("rejects unsafe host overrides before calling the upstream transport", async () => {
    clearRoutingEnv();
    process.env.AWS_BEARER_TOKEN_BEDROCK = "test-bedrock-key";
    const calls: CapturedRequest[] = [];
    const proxy = await __testing.startProxy({
      token: "fixed-test-token",
      transport: capturingTransport(calls),
    });
    const invalidOverrides = [
      "example.test/path",
      "example.test\\path",
      "user@example.test",
      "example.test?query=1",
      "example.test#fragment",
      "https://example.test/path",
    ];

    try {
      for (const override of invalidOverrides) {
        process.env.PI_BEDROCK_MANTLE_HOST = override;
        const response = await fetch(`${proxy.openAIBaseUrl}/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "openai.gpt-5.5", input: "hello" }),
        });
        assert.equal(response.status, 500, override);
        assert.match(await response.text(), /must be a hostname/, override);
      }
      assert.equal(calls.length, 0);
    } finally {
      proxy.close();
    }
  });

  test("contains a midstream upstream error and can close without leaking the server", async () => {
    clearRoutingEnv();
    process.env.AWS_BEARER_TOKEN_BEDROCK = "test-bedrock-key";
    const transport = (async () => {
      let sentChunk = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sentChunk) {
            sentChunk = true;
            controller.enqueue(new TextEncoder().encode("partial"));
            return;
          }
          controller.error(new Error("injected midstream failure"));
        },
      });
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    const proxy = await __testing.startProxy({
      token: "fixed-test-token",
      transport,
    });

    try {
      await assert.rejects(async () => {
        const response = await fetch(`${proxy.openAIBaseUrl}/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: "openai.gpt-5.5", input: "hello" }),
        });
        await response.text();
      });

      proxy.close();
      proxy.close();
      await assert.rejects(fetch(`${proxy.openAIBaseUrl}/responses`, {
        method: "POST",
        body: "{}",
      }));
    } finally {
      proxy.close();
    }
  });

  test("close aborts an in-flight upstream request and settles the local request", async () => {
    clearRoutingEnv();
    process.env.AWS_BEARER_TOKEN_BEDROCK = "test-bedrock-key";
    let transportSignal: AbortSignal | undefined;
    let releaseTransport!: () => void;
    let markTransportStarted!: () => void;
    const transportStarted = new Promise<void>((resolve) => {
      markTransportStarted = resolve;
    });
    const transport = (async (_input, init) => {
      const signal = init?.signal;
      assert.ok(signal);
      transportSignal = signal;
      markTransportStarted();
      return await new Promise<Response>((resolve, reject) => {
        releaseTransport = () => resolve(new Response("released"));
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }) as typeof fetch;
    const proxy = await __testing.startProxy({
      token: "fixed-test-token",
      transport,
    });
    const localRequest = fetch(`${proxy.openAIBaseUrl}/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "openai.gpt-5.5", input: "hello" }),
    }).then(
      async (response) => {
        await response.arrayBuffer();
        return "fulfilled" as const;
      },
      () => "rejected" as const,
    );

    await transportStarted;
    proxy.close();
    proxy.close();

    const timeout = Symbol("timeout");
    const outcome = await Promise.race([
      localRequest,
      delay(1_000).then(() => timeout),
    ]);
    if (outcome === timeout) {
      releaseTransport();
      await localRequest;
    }

    assert.ok(transportSignal);
    assert.equal(transportSignal.aborted, true);
    assert.notEqual(outcome, timeout, "local request did not settle after proxy close");
    assert.equal(outcome, "rejected");
  });
});

describe("normalizeBody", () => {
  test("removes unsupported OpenAI request controls and retains the model", () => {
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

    assert.equal(result.modelId, "openai.gpt-5.6-sol");
    assert.deepEqual(JSON.parse(result.body.toString("utf8")), {
      model: "openai.gpt-5.6-sol",
      input: [{ role: "user", content: "hello" }],
      stream: true,
    });
  });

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

  test("passes non-JSON request bytes through unchanged for both protocols", () => {
    const body = Buffer.from("not-json");
    for (const protocol of ["openai", "anthropic"] as const) {
      const result = __testing.normalizeBody(protocol, body);
      assert.equal(result.body, body);
      assert.equal(result.modelId, undefined);
    }
  });

  test("passes a top-level null Anthropic body through unchanged", () => {
    const body = Buffer.from("null");
    const result = __testing.normalizeBody("anthropic", body);
    assert.equal(result.modelId, undefined);
    assert.equal(result.body, body);
  });
});
