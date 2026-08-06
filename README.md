# pi-bedrock-mantle

`pi-bedrock-mantle` is a pi provider extension for Amazon Bedrock Mantle. It
supports two Mantle protocols:

- **OpenAI Responses**
  - `openai.gpt-5.5`
  - `openai.gpt-5.6-sol`
  - `openai.gpt-5.6-terra`
  - `openai.gpt-5.6-luna`
- **Anthropic Messages**
  - `anthropic.claude-sonnet-5`
  - `anthropic.claude-opus-5`

The minimum tested pi version is `0.82.1`.

## Install

```bash
pi install /path/to/pi-bedrock-mantle      # persist in ~/.pi/agent/settings.json
pi -e /path/to/pi-bedrock-mantle           # or load for one run
```

Use a model directly:

```bash
pi --provider amazon-bedrock-mantle --model openai.gpt-5.6-terra
pi --provider amazon-bedrock-mantle --model anthropic.claude-sonnet-5 --thinking high
pi --provider amazon-bedrock-mantle --model anthropic.claude-opus-5 --thinking xhigh
```

Set it as the default in `~/.pi/agent/settings.json`:

```json
{
  "defaultProvider": "amazon-bedrock-mantle",
  "defaultModel": "openai.gpt-5.6-terra"
}
```

## Models

| Model | Protocol | Regions | Context | Max out | $/Mtok in | $/Mtok out |
|---|---|---|---:|---:|---:|---:|
| `openai.gpt-5.6-sol` | Responses | us-east-2, us-east-1 | 272K | 128K | 5.00 | 30.00 |
| `openai.gpt-5.6-terra` | Responses | us-east-2, us-east-1, us-west-2 | 272K | 128K | 2.50 | 15.00 |
| `openai.gpt-5.6-luna` | Responses | us-east-2, us-east-1, us-west-2 | 272K | 128K | 1.00 | 6.00 |
| `openai.gpt-5.5` | Responses | us-east-2, us-east-1 | 272K | 128K | 5.50 | 33.00 |
| `anthropic.claude-sonnet-5` | Messages | us-east-1, eu-north-1, eu-west-1 | 1M | 128K | 2.00 | 10.00 |
| `anthropic.claude-opus-5` | Messages | us-east-1, eu-north-1, eu-west-1 | 1M | 128K | 5.00 | 25.00 |

Sonnet's $2/$10 rate is introductory and time-sensitive. pi stores one static
rate set per model and does not vary displayed cost by the selected region.

The OpenAI model thinking levels follow pi's OpenAI catalog: `off` maps to
`none`, `minimal` is unsupported, and `max` is available only for the GPT-5.6
models. Both Claude models use adaptive thinking.

## Auth

Authentication is resolved per request, in this order:

1. `AWS_BEARER_TOKEN_BEDROCK` is used as bearer auth for OpenAI Responses and
   as `x-api-key` auth for Anthropic Messages.
2. SigV4 uses the default AWS credential chain (`AWS_PROFILE`, static
   environment credentials, SSO cache, ECS/EKS, or IMDS roles).

SigV4 uses the `bedrock-mantle` service for both protocols. There is no `/login`
step. If the AWS credential chain resolves credentials, the request can be
signed.

## Environment

| Variable | Effect |
|---|---|
| `PI_BEDROCK_MANTLE_REGION` | Preferred region, then `AWS_REGION`, then `AWS_DEFAULT_REGION`, then `us-east-2` |
| `PI_BEDROCK_MANTLE_HOST` | Hostname override, optionally with a port. Do not include a scheme or path. This intentionally bypasses region clamping. |
| `AWS_BEARER_TOKEN_BEDROCK` | Use bearer or `x-api-key` authentication instead of SigV4 |
| `AWS_PROFILE` | Named profile for the AWS credential chain |

Mantle availability differs by model. A requested region is clamped to a
region that serves the selected model. Claude falls back to `us-east-1` from
unsupported requested regions. `PI_BEDROCK_MANTLE_HOST` bypasses that clamping
intentionally; a standard Mantle hostname also supplies the region used for
SigV4 signing.

Run `/mantle` in pi to print the resolved endpoint, region, and auth mode.

## Protocol behavior and limitations

The extension sends requests to the protocol-specific Mantle paths:

- OpenAI Responses: `https://bedrock-mantle.<region>.api.aws/openai/v1/responses`
- Anthropic Messages: `https://bedrock-mantle.<region>.api.aws/anthropic/v1/messages`

Both Claude models use adaptive thinking, eager tool input streaming, and
5-minute/1-hour prompt caching on system, messages, and tools.

Strict structured tools and native deferred tool references are disabled. pi
uses its safe normal-tool fallback. Mantle Messages rejects `output_config.format`,
so structured outputs are out of scope.

## How it works

The extension starts a loopback HTTP proxy on `127.0.0.1` and registers a normal
pi provider for the two protocols. For each request, the proxy selects the
model's region, removes pi's placeholder auth headers, and either applies
protocol-specific bearer authentication or signs the request with SigV4. It
then forwards the request to the matching Mantle path and streams the response
back to pi.

OpenAI requests have a few Mantle-incompatible fields removed before signing.
Claude Messages request bodies pass through unchanged. The proxy does not
convert either protocol; pi's native provider code handles message conversion,
reasoning, tool calls, usage, and cost.

## Development

```bash
npm install
npm run validate  # typecheck + unit tests
npm run check     # typecheck only
npm test          # unit tests only
```

`@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` are peer
dependencies supplied by pi at runtime. Both must be version `0.82.1` or newer.

## Verified

Previously verified against `pi 0.82.1`, AWS SSO profile credentials:

- `gpt-5.6-terra` — plain completion
- `gpt-5.5 --thinking high` — reasoning + `bash` tool call round trip
- `gpt-5.6-sol --thinking xhigh` — reasoning + tool call round trip
- `gpt-5.6-luna` with `AWS_REGION=eu-west-1` — region fallback to `us-east-2`
- `gpt-5.6-luna` — PNG image input
- standard-host override where host and `AWS_REGION` differ — signed with the host region
- clean package install, model discovery, TypeScript check, and 8 routing/auth/payload unit tests

On 2026-08-06, verified against `pi 0.84.0` with SigV4 via AWS profile credentials:

- `anthropic.claude-sonnet-5 --thinking high` — streamed response + `bash` tool call round trip returned `mantle-sonnet-ok`
- `anthropic.claude-opus-5 --thinking xhigh` — streamed response + `bash` tool call round trip returned `mantle-opus-ok`
- `anthropic.claude-sonnet-5` with `AWS_REGION=us-east-2` — fell back to `us-east-1` and returned `fallback-ok`
- `anthropic.claude-opus-5` with a `us-east-1` standard-host override and `AWS_REGION=us-east-2` — signed for `us-east-1` and returned `override-ok`
- `anthropic.claude-sonnet-5` — accepted and described a 1×1 PNG image
