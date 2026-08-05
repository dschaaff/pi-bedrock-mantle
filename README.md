# pi-bedrock-mantle

pi provider extension for **Amazon Bedrock Mantle** — OpenAI **GPT-5.5** and **GPT-5.6** (Sol / Terra / Luna) with AWS SigV4 auth.

Bedrock serves OpenAI's GPT-5.x models on the Mantle endpoint
(`https://bedrock-mantle.<region>.api.aws/openai/v1`), which speaks the OpenAI
**Responses** API. pi's built-in `amazon-bedrock` provider speaks Converse, so
those models are unreachable through it. This extension fills that gap until
[pi#6216](https://github.com/earendil-works/pi/pull/6216) (issue
[#5363](https://github.com/earendil-works/pi/issues/5363)) ships.

## Install

```bash
pi install /path/to/pi-bedrock-mantle      # persist in ~/.pi/agent/settings.json
pi -e /path/to/pi-bedrock-mantle           # or load for one run
```

```bash
pi --provider amazon-bedrock-mantle --model openai.gpt-5.6-terra
pi --provider amazon-bedrock-mantle --model openai.gpt-5.5 --thinking high
```

Set it as the default in `~/.pi/agent/settings.json`:

```json
{
  "defaultProvider": "amazon-bedrock-mantle",
  "defaultModel": "openai.gpt-5.6-terra"
}
```

## Models

| Model | Regions | Context | Max out | $/Mtok in | $/Mtok out |
|---|---|---|---|---|---|
| `openai.gpt-5.6-sol` | us-east-2, us-east-1 | 272K | 128K | 5.00 | 30.00 |
| `openai.gpt-5.6-terra` | us-east-2, us-east-1, us-west-2 | 272K | 128K | 2.50 | 15.00 |
| `openai.gpt-5.6-luna` | us-east-2, us-east-1, us-west-2 | 272K | 128K | 1.00 | 6.00 |
| `openai.gpt-5.5` | us-east-2, us-east-1 | 272K | 128K | 5.50 | 33.00 |

Thinking levels match pi's native OpenAI catalog for the same models: `off`
maps to effort `none`, `minimal` is unsupported, and `max` is 5.6-only.

## Auth

Resolved per request, in order:

1. `AWS_BEARER_TOKEN_BEDROCK` — long-lived Bedrock API key, sent as a bearer token.
2. **SigV4** (service `bedrock-mantle`) using the default AWS credential chain:
   `AWS_PROFILE` / SSO cache, static env credentials, ECS/EKS/IMDS roles.

No `/login` step: if `aws sts get-caller-identity` works, so does this.

## Environment

| Variable | Effect |
|---|---|
| `PI_BEDROCK_MANTLE_REGION` | Preferred region (else `AWS_REGION`, `AWS_DEFAULT_REGION`, else `us-east-2`) |
| `PI_BEDROCK_MANTLE_HOST` | Hostname override (optionally with a port), e.g. a private gateway; do not include a scheme or path |
| `AWS_BEARER_TOKEN_BEDROCK` | Use bearer auth instead of SigV4 |
| `AWS_PROFILE` | Named profile for the credential chain |

Mantle availability differs per model, so the requested region is clamped to one
that actually serves the selected model (e.g. `AWS_REGION=eu-west-1` with
`gpt-5.6-luna` routes to `us-east-2`).

Run `/mantle` in pi to print the resolved endpoint, region, and auth mode.

## How it works

SigV4 signs the request body, but pi's `openai-responses` path can only send a
static bearer token, and pi's internal conversion helpers aren't importable from
extensions (deep `@earendil-works/pi-ai/api/*` imports don't resolve, and would
break in the compiled Bun binary). So the extension:

1. starts a loopback HTTP proxy on `127.0.0.1:<random port>` behind a random path
   token, unref'd so it never holds the process open;
2. registers a normal `openai-responses` provider pointed at that proxy;
3. per request: strips the placeholder `Authorization` header and the fields
   Mantle rejects (`store`, `prompt_cache_key`, `prompt_cache_retention`,
   `prompt_cache_options`, `service_tier`), picks the region from the body's
   `model`, signs with SigV4 (or attaches the bearer token), forwards to Mantle,
   and streams the SSE response back untouched.

Everything else — message conversion, reasoning summaries, encrypted reasoning
replay, tool calls, usage and cost — is pi's native code, so behavior tracks the
built-in OpenAI provider and the swap to the upstream
`amazon-bedrock-mantle-openai-responses` provider will be a drop-in change.

The extension also normalizes Mantle's context-overflow wording to
`context_length_exceeded` (scoped to this provider) so pi auto-compacts and
retries instead of failing the turn.

## Development

```bash
npm install
npm run validate  # typecheck + unit tests
npm run check     # typecheck only
npm test          # unit tests only
```

`@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` are peer deps
supplied by pi at runtime.

## Verified

Against `pi 0.82.1`, AWS SSO profile credentials:

- `gpt-5.6-terra` — plain completion
- `gpt-5.5 --thinking high` — reasoning + `bash` tool call round trip
- `gpt-5.6-sol --thinking xhigh` — reasoning + tool call round trip
- `gpt-5.6-luna` with `AWS_REGION=eu-west-1` — region fallback to `us-east-2`
- `gpt-5.6-luna` — PNG image input
- standard-host override where host and `AWS_REGION` differ — signed with the host region
- clean package install, model discovery, TypeScript check, and 8 routing/auth/payload unit tests
