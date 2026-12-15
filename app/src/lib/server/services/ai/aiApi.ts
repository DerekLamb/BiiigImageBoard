import { createHash, timingSafeEqual } from 'node:crypto';
import { env } from '$env/dynamic/private';

const MIN_TOKEN_LENGTH = 16;
const DEFAULT_RATE_LIMIT_PER_MINUTE = 120;
const RATE_WINDOW_MS = 60_000;

export interface AiApiConfig {
	enabled: boolean;
	token: string;
	allowedIps: string[];
	rateLimitPerMinute: number;
}

function truthy(value: string | undefined): boolean {
	if (!value) return false;
	return ['true', '1', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function positiveInteger(value: string | undefined, fallback: number): number {
	if (value === undefined || value.trim() === '') return fallback;
	const parsed = Number.parseInt(value, 10);
	return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * Fail closed: the API is only enabled when BOTH the enable flag is truthy and
 * a sufficiently strong token is configured. A short/missing token keeps the
 * whole surface disabled rather than running with a weak credential.
 */
export function parseAiApiConfig(values: Record<string, string | undefined>): AiApiConfig {
	const token = (values.AI_API_TOKEN ?? '').trim();
	const enabled = truthy(values.AI_API_ENABLED) && token.length >= MIN_TOKEN_LENGTH;
	const allowedIps = (values.AI_API_ALLOWED_IPS ?? '')
		.split(',')
		.map((ip) => ip.trim())
		.filter(Boolean);
	return {
		enabled,
		token: enabled ? token : '',
		allowedIps,
		rateLimitPerMinute: positiveInteger(
			values.AI_API_RATE_LIMIT_PER_MINUTE,
			DEFAULT_RATE_LIMIT_PER_MINUTE
		)
	};
}

export function getAiApiConfig(): AiApiConfig {
	return parseAiApiConfig(env);
}

export function extractAiToken(headers: Headers): string | null {
	const authorization = headers.get('authorization');
	if (authorization) {
		const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
		if (match?.[1]) return match[1].trim();
	}
	const headerToken = headers.get('x-ai-token');
	return headerToken && headerToken.trim() ? headerToken.trim() : null;
}

/** Constant-time token comparison (hash both first so lengths stay hidden). */
export function aiTokensMatch(provided: string | null, expected: string): boolean {
	if (!provided || !expected) return false;
	const left = createHash('sha256').update(provided).digest();
	const right = createHash('sha256').update(expected).digest();
	return timingSafeEqual(left, right);
}

export interface RateLimitResult {
	allowed: boolean;
	retryAfterSeconds: number;
}

export function createAiRateLimiter(
	limitPerMinute: number,
	options: { now?: () => number; windowMs?: number } = {}
) {
	const now = options.now ?? Date.now;
	const windowMs = options.windowMs ?? RATE_WINDOW_MS;
	const buckets = new Map<string, { windowStart: number; count: number }>();

	return {
		check(key: string): RateLimitResult {
			if (limitPerMinute <= 0) {
				return { allowed: true, retryAfterSeconds: 0 };
			}
			const current = now();
			let bucket = buckets.get(key);
			if (!bucket || current - bucket.windowStart >= windowMs) {
				bucket = { windowStart: current, count: 0 };
				buckets.set(key, bucket);
			}
			if (bucket.count >= limitPerMinute) {
				return {
					allowed: false,
					retryAfterSeconds: Math.max(
						1,
						Math.ceil((windowMs - (current - bucket.windowStart)) / 1000)
					)
				};
			}
			bucket.count += 1;
			// Keep the map bounded if a deployment sees many source addresses.
			if (buckets.size > 1000) {
				for (const [bucketKey, entry] of buckets) {
					if (current - entry.windowStart >= windowMs) buckets.delete(bucketKey);
				}
			}
			return { allowed: true, retryAfterSeconds: 0 };
		},
		reset(): void {
			buckets.clear();
		}
	};
}

let sharedLimiter: ReturnType<typeof createAiRateLimiter> | null = null;
let sharedLimiterLimit = -1;

function getSharedLimiter(limitPerMinute: number) {
	if (!sharedLimiter || sharedLimiterLimit !== limitPerMinute) {
		sharedLimiter = createAiRateLimiter(limitPerMinute);
		sharedLimiterLimit = limitPerMinute;
	}
	return sharedLimiter;
}

export interface AiGuardEvent {
	request: Request;
	getClientAddress?: () => string;
}

const COMMON_SECURITY_HEADERS: Record<string, string> = {
	'Cache-Control': 'no-store',
	'X-Robots-Tag': 'noindex, nofollow',
	'Referrer-Policy': 'no-referrer'
};

export function aiJson(
	data: unknown,
	init: { status?: number; headers?: HeadersInit } = {}
): Response {
	const headers = new Headers(init.headers);
	for (const [name, value] of Object.entries(COMMON_SECURITY_HEADERS)) {
		headers.set(name, value);
	}
	headers.set('Content-Type', 'application/json; charset=utf-8');
	return new Response(JSON.stringify(data), { status: init.status ?? 200, headers });
}

export function aiError(
	status: number,
	message: string,
	extraHeaders: Record<string, string> = {}
): Response {
	return aiJson({ error: message }, { status, headers: extraHeaders });
}

export function aiMediaHeaders(init: Record<string, string> = {}): Headers {
	const headers = new Headers();
	for (const [name, value] of Object.entries(COMMON_SECURITY_HEADERS)) {
		headers.set(name, value);
	}
	headers.set('Content-Disposition', 'inline');
	for (const [name, value] of Object.entries(init)) headers.set(name, value);
	return headers;
}

/**
 * Request gate shared by every `/api/ai/*` route. Returns a Response to short-
 * circuit the request, or `null` when the caller is authorized. Disabled
 * deployments answer 404 so the surface is indistinguishable from a missing
 * route; enabled-but-bad-token answers 401; optional IP allowlist enforces 403.
 */
export function guardAiRequest(event: AiGuardEvent): Response | null {
	const config = getAiApiConfig();
	if (!config.enabled) {
		return aiError(404, 'Not found');
	}

	let clientAddress: string | undefined;
	try {
		clientAddress = event.getClientAddress?.();
	} catch {
		clientAddress = undefined;
	}

	if (
		config.allowedIps.length > 0 &&
		(!clientAddress || !config.allowedIps.includes(clientAddress))
	) {
		return aiError(403, 'Forbidden');
	}

	const provided = extractAiToken(event.request.headers);
	if (!aiTokensMatch(provided, config.token)) {
		return aiError(401, 'Unauthorized', { 'WWW-Authenticate': 'Bearer realm="ai-api"' });
	}

	if (config.rateLimitPerMinute > 0) {
		const result = getSharedLimiter(config.rateLimitPerMinute).check(clientAddress ?? 'unknown');
		if (!result.allowed) {
			return aiError(429, 'Rate limit exceeded', {
				'Retry-After': String(result.retryAfterSeconds)
			});
		}
	}

	return null;
}
