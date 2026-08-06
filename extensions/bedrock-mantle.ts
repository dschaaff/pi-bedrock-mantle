/**
 * Amazon Bedrock Mantle provider for pi — OpenAI Responses and Anthropic Messages.
 *
 * Bedrock Mantle serves OpenAI GPT-5.x models at `/openai/v1/responses` and
 * Anthropic Claude models at `/anthropic/v1/messages`. The built-in
 * `amazon-bedrock` provider can't reach these endpoints because it speaks the
 * Bedrock Runtime Converse protocol.
 *
 * Rather than reimplement either protocol, this extension starts a token-protected
 * loopback proxy and registers pi's native `openai-responses` and
 * `anthropic-messages` implementations against it. The proxy removes unsupported
 * OpenAI request fields, forwards Anthropic request bytes unchanged, applies AWS
 * authentication, and streams each upstream response back to pi.
 *
 * Auth resolution, in order:
 *   1. `AWS_BEARER_TOKEN_BEDROCK` (long-lived Bedrock API key) → bearer auth for
 *      OpenAI Responses or `x-api-key` for Anthropic Messages
 *   2. SigV4 (service `bedrock-mantle`) via the default AWS credential chain
 *      (`AWS_PROFILE`, environment credentials, SSO cache, ECS/EKS/IMDS roles)
 *
 * Install:
 *   pi install /path/to/pi-bedrock-mantle      # or: pi -e /path/to/pi-bedrock-mantle
 *   pi --provider amazon-bedrock-mantle --model openai.gpt-5.6-terra
 *   pi --provider amazon-bedrock-mantle --model anthropic.claude-sonnet-5
 *
 * Env:
 *   PI_BEDROCK_MANTLE_REGION    preferred region (falls back to AWS_REGION, AWS_DEFAULT_REGION)
 *   PI_BEDROCK_MANTLE_HOST      hostname override, e.g. a private gateway
 *   AWS_BEARER_TOKEN_BEDROCK    use protocol-specific API-key auth instead of SigV4
 *   AWS_PROFILE                 named profile for the credential chain
 */

import { randomBytes } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { Hash } from "@smithy/hash-node";
import { SignatureV4 } from "@smithy/signature-v4";
import type {
	AnthropicMessagesCompat,
	OpenAIResponsesCompat,
	ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// =============================================================================
// Catalog
// =============================================================================

const PROVIDER_ID = "amazon-bedrock-mantle";
const SIGV4_SERVICE = "bedrock-mantle";
const DEFAULT_REGION = "us-east-2";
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

/**
 * Per-model region availability; the first entry is the deterministic fallback
 * when the requested region can't serve the model.
 * https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards-openai.html
 * https://docs.aws.amazon.com/bedrock/latest/userguide/models-region-compatibility.html
 */
const MODEL_REGIONS: Record<string, readonly string[]> = {
	"openai.gpt-5.5": ["us-east-2", "us-east-1"],
	"openai.gpt-5.6-sol": ["us-east-2", "us-east-1"],
	"openai.gpt-5.6-terra": ["us-east-2", "us-east-1", "us-west-2"],
	"openai.gpt-5.6-luna": ["us-east-2", "us-east-1", "us-west-2"],
	"anthropic.claude-sonnet-5": ["us-east-1", "eu-north-1", "eu-west-1"],
	"anthropic.claude-opus-5": ["us-east-1", "eu-north-1", "eu-west-1"],
};

/**
 * Thinking maps mirror pi's native OpenAI catalog for the same models: `off`
 * maps to effort `none`, `minimal` is unsupported, and only 5.6 exposes `max`.
 */
const GPT_5_5_THINKING = {
	off: "none",
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: "xhigh",
	max: null,
} as const;

const GPT_5_6_THINKING = { ...GPT_5_5_THINKING, max: "max" } as const;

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

/**
 * Request fields pi's OpenAI Responses path sends that Mantle does not accept.
 * Dropping them here keeps the native provider code untouched.
 */
const UNSUPPORTED_BODY_FIELDS = [
	"store",
	"prompt_cache_key",
	"prompt_cache_retention",
	"prompt_cache_options",
	"service_tier",
] as const;

/** Headers that must never reach the signer (they break SigV4 or leak the placeholder key). */
const STRIPPED_REQUEST_HEADERS = new Set([
	"authorization",
	"x-api-key",
	"host",
	"connection",
	"content-length",
	"transfer-encoding",
	"accept-encoding",
	"x-amz-date",
	"x-amz-security-token",
	"x-amz-content-sha256",
	"x-stainless-arch",
	"x-stainless-lang",
	"x-stainless-os",
	"x-stainless-package-version",
	"x-stainless-runtime",
	"x-stainless-runtime-version",
	"x-stainless-retry-count",
	"x-stainless-timeout",
	"session_id",
	"x-client-request-id",
	"openai-organization",
	"openai-project",
]);

/** Response headers that must not be copied back to the local client. */
const STRIPPED_RESPONSE_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding", "connection"]);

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

// =============================================================================
// Env / endpoint / auth
// =============================================================================

function env(name: string): string | undefined {
	const value = process.env[name]?.trim();
	return value ? value : undefined;
}

/** Return the region encoded in a standard Mantle hostname. */
function regionFromMantleHost(host: string): string | undefined {
	return host.toLowerCase().match(/^bedrock-mantle\.([a-z0-9-]+)\.api\.aws(?::\d+)?$/)?.[1];
}

const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** Validate a hostname override before it is interpolated into an HTTPS URL. */
function hostOverride(): string | undefined {
	const host = env("PI_BEDROCK_MANTLE_HOST");
	if (!host) return undefined;
	const match = /^([^:]+)(?::([0-9]+))?$/.exec(host);
	const hostname = match?.[1];
	const port = match?.[2];
	const validHostname =
		hostname !== undefined &&
		hostname.length <= 253 &&
		hostname.split(".").every((label) => HOSTNAME_LABEL.test(label));
	const validPort = port === undefined || Number(port) <= 65_535;
	if (/[/\\@?#\s]/.test(host) || !match || !validHostname || !validPort) {
		throw new Error(
			"PI_BEDROCK_MANTLE_HOST must be a hostname (optionally with a numeric port), not a URL or path",
		);
	}
	try {
		new URL(`https://${host}/`);
	} catch {
		throw new Error(
			"PI_BEDROCK_MANTLE_HOST must be a hostname (optionally with a numeric port), not a URL or path",
		);
	}
	return host;
}

/** Resolve the Mantle host and SigV4 region for a model id. */
function resolveEndpoint(modelId: string): { host: string; region: string } {
	const override = hostOverride();
	const hostRegion = override ? regionFromMantleHost(override) : undefined;
	if (hostRegion) return { host: override!, region: hostRegion };

	const requested =
		env("PI_BEDROCK_MANTLE_REGION") ?? env("AWS_REGION") ?? env("AWS_DEFAULT_REGION") ?? undefined;
	const supported = MODEL_REGIONS[modelId];
	const region =
		requested && (!supported || supported.includes(requested))
			? requested
			: (supported?.[0] ?? requested ?? DEFAULT_REGION);
	return { host: override ?? `bedrock-mantle.${region}.api.aws`, region };
}

function bearerToken(): string | undefined {
	return env("AWS_BEARER_TOKEN_BEDROCK");
}

/** SigV4 signers are cached per region+profile; each owns a credential provider. */
const signers = new Map<string, SignatureV4>();

function getSigner(region: string): SignatureV4 {
	const profile = env("AWS_PROFILE");
	const key = `${region}\u0000${profile ?? ""}`;
	const cached = signers.get(key);
	if (cached) return cached;
	const signer = new SignatureV4({
		service: SIGV4_SERVICE,
		region,
		sha256: Hash.bind(null, "sha256"),
		credentials: defaultProvider(profile ? { profile } : {}),
	});
	signers.set(key, signer);
	return signer;
}

// =============================================================================
// Signing proxy
// =============================================================================

interface ProxyHandle {
	openAIBaseUrl: string;
	anthropicBaseUrl: string;
	close(): void;
}

interface StartProxyOptions {
	transport?: typeof fetch;
	token?: string;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

/**
 * Extract the model id used for region routing. Field stripping and
 * canonicalization are OpenAI-only; Anthropic bodies pass through byte-for-byte.
 * Non-JSON or non-object bodies pass through untouched.
 */
function normalizeBody(
	protocol: MantleProtocol,
	raw: Buffer,
): { body: Buffer; modelId?: string } {
	if (raw.length === 0) return { body: raw };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.toString("utf8"));
	} catch {
		return { body: raw };
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { body: raw };
	}
	const object = parsed as Record<string, unknown>;
	const modelId = typeof object.model === "string" ? object.model : undefined;
	if (protocol === "anthropic") return { body: raw, modelId };
	for (const field of UNSUPPORTED_BODY_FIELDS) delete object[field];
	return { body: Buffer.from(JSON.stringify(object), "utf8"), modelId };
}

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

function sendError(res: ServerResponse, status: number, message: string): void {
	const payload = JSON.stringify({ error: { type: "bedrock_mantle_proxy_error", message } });
	res.writeHead(status, { "content-type": "application/json" });
	res.end(payload);
}

async function handleRequest(
	token: string,
	transport: typeof fetch,
	activeRequests: Set<AbortController>,
	req: IncomingMessage,
	res: ServerResponse,
): Promise<void> {
	// The path token keeps other local processes from using this as an open
	// AWS-signing relay; the proxy only ever forwards to the Mantle host.
	const requestPath = req.url ?? "/";
	if (!requestPath.startsWith(`/${token}/`)) return sendError(res, 403, "Invalid proxy token");
	const forwardTarget = requestPath.slice(token.length + 1);
	const classified = classifyUpstreamTarget(forwardTarget);
	if (!classified) return sendError(res, 404, `Unsupported path ${forwardTarget}`);
	if (req.method !== "POST") return sendError(res, 405, `Unsupported method ${req.method}`);

	const raw = await readBody(req);
	const { body, modelId } = normalizeBody(classified.protocol, raw);
	const { host, region } = resolveEndpoint(modelId ?? "");
	const url = new URL(`https://${host}${classified.pathname}`);

	const abort = new AbortController();
	const abortOnClientClose = () => {
		if (!res.writableEnded) abort.abort();
	};
	activeRequests.add(abort);
	// Propagate client disconnects (Esc in pi) to the upstream request.
	res.on("close", abortOnClientClose);

	try {
		let upstream: Response;
		try {
			upstream = await transport(url, {
				method: "POST",
				headers: await authHeaders(classified.protocol, url, body, region, {
					...req.headers,
					"content-type": "application/json",
				}),
				// Uint8Array view keeps the exact bytes that were signed.
				body: new Uint8Array(body),
				signal: abort.signal,
			});
		} catch (error) {
			if (abort.signal.aborted) {
				res.destroy();
				return;
			}
			return sendError(res, 502, error instanceof Error ? error.message : String(error));
		}

		const responseHeaders: Record<string, string> = {};
		upstream.headers.forEach((value, name) => {
			if (!STRIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) responseHeaders[name] = value;
		});
		res.writeHead(upstream.status, responseHeaders);

		if (!upstream.body) {
			res.end();
			return;
		}
		// Stream SSE straight through so pi sees deltas as they arrive. Awaiting
		// pipeline contains source errors and destroys the local response.
		try {
			await pipeline(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]), res);
		} catch {
			res.destroy();
		}
	} finally {
		res.off("close", abortOnClientClose);
		activeRequests.delete(abort);
	}
}

async function startProxy(options: StartProxyOptions = {}): Promise<ProxyHandle> {
	const token = options.token ?? randomBytes(16).toString("hex");
	const transport = options.transport ?? fetch;
	const activeRequests = new Set<AbortController>();
	const server: Server = createServer((req, res) => {
		handleRequest(token, transport, activeRequests, req, res).catch((error) => {
			if (!res.headersSent) {
				sendError(res, 500, error instanceof Error ? error.message : String(error));
			} else {
				res.destroy();
			}
		});
	});
	// Long agent turns: don't let Node time out an in-flight stream.
	server.requestTimeout = 0;
	server.headersTimeout = 0;
	server.timeout = 0;
	server.keepAliveTimeout = 60_000;

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => resolve());
	});
	// Never hold the process open on exit.
	server.unref();

	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Bedrock Mantle proxy failed to bind a port");
	}

	const localRoot = `http://127.0.0.1:${address.port}/${token}`;
	let closed = false;
	return {
		openAIBaseUrl: `${localRoot}/openai/v1`,
		anthropicBaseUrl: `${localRoot}/anthropic`,
		close: () => {
			if (closed) return;
			closed = true;
			for (const controller of activeRequests) controller.abort();
			server.close();
			server.closeAllConnections();
		},
	};
}

// =============================================================================
// Extension entry point
// =============================================================================

/** Mantle overflow wording that pi's built-in overflow patterns don't match. */
const OVERFLOW_PATTERN =
	/(maximum context length|context[_ ]length[_ ]exceeded|input (?:is |tokens )?(?:too long|exceeds?)|exceeds the maximum number of tokens)/i;

export default async function (pi: ExtensionAPI) {
	const proxy = await startProxy();

	pi.registerProvider(PROVIDER_ID, {
		name: "Amazon Bedrock Mantle",
		baseUrl: proxy.openAIBaseUrl,
		// Auth happens in the proxy (SigV4 or Bedrock API key); pi still requires a
		// non-empty key, and the proxy strips this header before signing.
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

	// Normalize context-overflow errors so pi compacts and retries instead of
	// failing the turn. Scoped to this provider; rate limits are left alone.
	pi.on("message_end", (event, ctx) => {
		const message = event.message;
		if (message.role !== "assistant" || message.stopReason !== "error") return;
		if (message.provider !== PROVIDER_ID && ctx.model?.provider !== PROVIDER_ID) return;

		const errorMessage = message.errorMessage ?? "";
		if (errorMessage.includes("context_length_exceeded")) return;
		if (!OVERFLOW_PATTERN.test(errorMessage)) return;

		return { message: { ...message, errorMessage: `context_length_exceeded: ${errorMessage}` } };
	});

	// Diagnostics: endpoint, region, and auth mode as currently resolved.
	pi.registerCommand("mantle", {
		description: "Show Bedrock Mantle endpoint, region, and auth mode",
		handler: async (_args, ctx) => {
			const profile = env("AWS_PROFILE");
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
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.on("session_shutdown", () => {
		proxy.close();
	});
}

/** Narrow test surface; not used by pi at runtime. */
export const __testing = {
	authHeaders,
	sanitizeRequestHeaders,
	classifyUpstreamTarget,
	models: MODELS,
	normalizeBody,
	regionFromMantleHost,
	startProxy,
	resolveEndpoint,
};
