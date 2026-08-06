# Bedrock Mantle Claude 5 Support Design

## Summary

Extend the existing `amazon-bedrock-mantle` provider so it exposes Claude Sonnet 5 and Claude Opus 5 alongside the existing OpenAI GPT models. The provider will keep one loopback signing proxy and one provider ID, but each model will select the protocol pi uses to serialize and stream requests.

The Claude models will use Bedrock Mantle's Anthropic-native Messages endpoint. They will not be sent through Mantle's OpenAI Responses endpoint, which does not support these models.

## Goals

- Add `anthropic.claude-sonnet-5` and `anthropic.claude-opus-5` to `amazon-bedrock-mantle`.
- Preserve the current GPT model behavior and command-line interface.
- Use pi's native `anthropic-messages` request conversion and stream handling.
- Reuse the existing loopback proxy for SigV4 and Bedrock API-key authentication.
- Route each Claude model only to Mantle regions where the direct model ID is available.
- Cover routing, payload handling, authentication, and catalog metadata with automated tests.
- Document both protocol families and their authentication differences.

## Non-goals

- Dynamic model discovery through Mantle's `/v1/models` endpoint.
- Bedrock geographic or global inference-profile IDs on the Mantle endpoint.
- A custom Anthropic message serializer or SSE parser.
- Structured outputs through Mantle's Messages API. AWS rejects `output_config.format` on this endpoint.
- Automatic retry in a second region after an upstream request fails.
- Changes to pi's built-in `amazon-bedrock` provider.

## Architecture

### One provider with model-level protocol overrides

Keep the provider ID `amazon-bedrock-mantle`. GPT models continue using the provider-level `openai-responses` configuration. Each Claude model overrides:

```ts
api: "anthropic-messages"
baseUrl: proxy.anthropicBaseUrl
```

Pi's native API implementations remain responsible for:

- converting pi messages and tools to the upstream protocol;
- adaptive-thinking request fields;
- prompt-cache markers;
- parsing SSE events;
- reasoning and signature replay;
- tool calls, usage, and cost calculation.

The extension remains responsible for endpoint selection, request normalization, authentication, forwarding, and response streaming.

### Shared dual-protocol loopback proxy

Change the proxy handle to expose two base URLs:

```ts
interface ProxyHandle {
  openAIBaseUrl: string;
  anthropicBaseUrl: string;
  close(): void;
}
```

Both URLs use the same random path token and loopback server:

```text
http://127.0.0.1:<port>/<token>/openai/v1
http://127.0.0.1:<port>/<token>/anthropic
```

Pi's OpenAI client appends `/responses` to the first URL. Pi's Anthropic client appends `/v1/messages` to the second URL. The proxy therefore receives one of these allowed upstream paths:

```text
/openai/v1/*
/anthropic/v1/*
```

Every other path remains rejected locally. Only POST requests are allowed for inference.

## Static model catalog

Add these model entries:

| Model ID | API | Context | Max output | Input | Reasoning |
|---|---|---:|---:|---|---|
| `anthropic.claude-sonnet-5` | `anthropic-messages` | 1,000,000 | 128,000 | text, image | adaptive |
| `anthropic.claude-opus-5` | `anthropic-messages` | 1,000,000 | 128,000 | text, image | adaptive |

Use the current pi 0.82.1 catalog metadata as the source for costs, thinking levels, and Anthropic compatibility flags. Both models set `forceAdaptiveThinking: true`. Opus 5 also disables the temperature field through its compatibility metadata. The implementation will retain pi's supported `xhigh` and `max` mappings for both models; signed Mantle probes accepted those levels for both models on 2026-08-06.

The catalog is static. Availability is not queried during extension startup. This preserves offline model listing and avoids requiring AWS credentials before the first inference request.

## Region routing

Mantle uses direct Claude model IDs, not Bedrock Runtime inference profiles. A direct ID can return `404 not_found_error` from a Mantle region where the model is unavailable. Signed probes confirmed this behavior in `us-east-2` and successful inference in `us-east-1`.

Use these ordered region lists, based on the intersection of AWS Mantle endpoint regions and each model's in-region availability:

```ts
"anthropic.claude-sonnet-5": [
  "us-east-1",
  "eu-north-1",
  "eu-west-1",
  "us-gov-west-1",
]

"anthropic.claude-opus-5": [
  "us-east-1",
  "eu-north-1",
  "eu-west-1",
]
```

`resolveEndpoint()` keeps the existing behavior:

1. A standard Mantle hostname override controls both host and signing region.
2. A requested supported region is used as-is.
3. An unsupported requested region falls back to the model's first region.
4. Claude's deterministic fallback is therefore `us-east-1`.
5. GPT routing remains unchanged.

The proxy will not retry another region after an upstream response. The `/mantle` command will show the selected endpoint for every model.

## Request processing

### Path classification

Classify each validated path as `openai` or `anthropic` before normalizing the body. The classification result drives payload handling and API-key authentication.

### Body handling

For OpenAI requests:

- parse JSON when possible;
- remove the existing unsupported OpenAI request fields;
- extract `model` for endpoint routing;
- serialize the normalized object and sign those exact bytes.

For Anthropic requests:

- parse JSON only to extract `model` for endpoint routing;
- preserve the original body bytes without removing or reserializing any fields;
- allow Anthropic fields such as `thinking`, `output_config`, `cache_control`, `service_tier`, and tool configuration to reach Mantle unchanged.

Non-JSON request bytes continue passing through unchanged, although normal pi inference requests are JSON.

## Authentication

### SigV4

SigV4 continues using service `bedrock-mantle` and the resolved endpoint region. Before signing, remove client placeholder credentials and stale signing headers, including:

- `authorization`;
- `x-api-key`;
- `host`;
- `content-length`;
- `x-amz-date`;
- `x-amz-security-token`;
- `x-amz-content-sha256`.

The signature covers the exact forwarded body bytes and protocol-specific headers, including `anthropic-version` on Messages requests.

### Bedrock API key

`AWS_BEARER_TOKEN_BEDROCK` remains the extension's API-key environment variable for backward compatibility. Apply it according to the selected protocol:

- OpenAI: `Authorization: Bearer <token>`
- Anthropic: `x-api-key: <token>`

Do not forward pi's placeholder credential header. The proxy replaces it with the real protocol-specific credential.

## Error handling

Keep the current local proxy error envelope and status behavior:

- invalid random token: 403;
- unsupported path: 404;
- unsupported method: 405;
- credential resolution or upstream transport failure: 502;
- unexpected proxy failure before response headers: 500.

Upstream status codes, headers, and response bodies continue passing through unchanged. Client disconnects abort the upstream request.

The existing context-overflow normalization remains scoped to the provider and applies to both protocol families when the upstream error text matches the provider-specific pattern. Rate-limit and throttling errors remain untouched.

## Diagnostics

Update `/mantle` to report both protocol base paths and every model's resolved region and upstream endpoint. Claude entries should show `/anthropic/v1/messages`; GPT entries should continue showing `/openai/v1`.

The command must not resolve credentials or make a network request.

## Testing

Automated tests must not require AWS credentials, network access, or paid inference.

Add unit coverage for:

- Claude catalog IDs, APIs, costs, context limits, output limits, thinking maps, and compatibility flags;
- Claude supported-region selection and deterministic fallback;
- standard Mantle hostname overrides controlling the signing region;
- OpenAI body normalization retaining its current behavior;
- Anthropic body handling preserving the original bytes and all Anthropic fields;
- path classification accepting the two allowed protocol families and rejecting other paths;
- SigV4 authorization for an Anthropic Messages URL;
- Bedrock API-key authentication using bearer auth for OpenAI and `x-api-key` for Anthropic;
- removal of placeholder `authorization` and `x-api-key` headers;
- no regressions in the existing GPT routing and payload tests.

Expose only narrow pure helpers and static catalog data through `__testing`. Do not export the proxy server or runtime provider entry point.

Run:

```bash
npm run check
npm test
npm run validate
```

Manual verification with an authenticated AWS profile covers behavior the unit suite cannot prove:

```bash
pi --provider amazon-bedrock-mantle --model anthropic.claude-sonnet-5 --thinking high
pi --provider amazon-bedrock-mantle --model anthropic.claude-opus-5 --thinking xhigh
```

Verify plain streaming, adaptive thinking, one tool-call round trip for each model, and image input for at least one model.

## Documentation changes

Update `README.md` with:

- Claude 5 in the provider description;
- a combined model table with protocol and region columns;
- invocation examples for both Claude models;
- the two Mantle upstream paths;
- protocol-specific API-key headers;
- Claude region fallback behavior;
- the fact that Mantle Messages does not support structured outputs;
- manual verification results after they have been run.

Update `package.json` so its description mentions OpenAI Responses and Anthropic Messages support.

## Acceptance criteria

- Existing GPT models still complete, reason, call tools, and accept images as before.
- Sonnet 5 and Opus 5 appear under `amazon-bedrock-mantle` in pi's model list.
- Both Claude models complete through Mantle's `/anthropic/v1/messages` endpoint.
- Adaptive thinking and tool calls work for both Claude models.
- At least one Claude model accepts image input.
- SigV4 and `AWS_BEARER_TOKEN_BEDROCK` work for both protocol families.
- Unsupported requested Claude regions fall back to `us-east-1` before sending the request.
- Automated type checks and tests pass without AWS access.
- README examples and diagnostics match runtime behavior.
