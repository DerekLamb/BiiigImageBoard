import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('$env/dynamic/private', () => ({ env: {} }));

import { env } from '$env/dynamic/private';
import {
	aiError,
	aiJson,
	aiTokensMatch,
	createAiRateLimiter,
	extractAiToken,
	guardAiRequest,
	parseAiApiConfig
} from '../aiApi';

const TOKEN = 'this-is-a-long-test-token-123456';

function event(headers: Record<string, string> = {}, ip = '127.0.0.1') {
	return {
		request: new Request('https://example.test/api/ai', { headers }),
		getClientAddress: () => ip
	};
}

beforeEach(() => {
	for (const key of [
		'AI_API_ENABLED',
		'AI_API_TOKEN',
		'AI_API_ALLOWED_IPS',
		'AI_API_RATE_LIMIT_PER_MINUTE'
	]) {
		delete (env as Record<string, string | undefined>)[key];
	}
});

describe('AI API config', () => {
	it('is disabled by default and when the token is short', () => {
		expect(parseAiApiConfig({}).enabled).toBe(false);
		expect(parseAiApiConfig({ AI_API_ENABLED: 'true' }).enabled).toBe(false);
		expect(parseAiApiConfig({ AI_API_ENABLED: 'true', AI_API_TOKEN: 'short' }).enabled).toBe(false);
		expect(parseAiApiConfig({ AI_API_TOKEN: TOKEN }).enabled).toBe(false);
	});

	it('enables only with both the flag and a strong token', () => {
		const config = parseAiApiConfig({
			AI_API_ENABLED: 'true',
			AI_API_TOKEN: TOKEN,
			AI_API_ALLOWED_IPS: ' 10.0.0.1, 10.0.0.2 ',
			AI_API_RATE_LIMIT_PER_MINUTE: '30'
		});
		expect(config).toEqual({
			enabled: true,
			token: TOKEN,
			allowedIps: ['10.0.0.1', '10.0.0.2'],
			rateLimitPerMinute: 30
		});
	});
});

describe('AI token auth', () => {
	it('accepts Bearer and X-AI-Token, preferring Authorization', () => {
		expect(extractAiToken(new Headers({ Authorization: `Bearer ${TOKEN}` }))).toBe(TOKEN);
		expect(extractAiToken(new Headers({ 'X-AI-Token': TOKEN }))).toBe(TOKEN);
		expect(extractAiToken(new Headers({ Authorization: 'Bearer a', 'X-AI-Token': 'b' }))).toBe('a');
		expect(extractAiToken(new Headers())).toBeNull();
	});

	it('compares tokens in constant time and rejects missing/wrong tokens', () => {
		expect(aiTokensMatch(TOKEN, TOKEN)).toBe(true);
		expect(aiTokensMatch(TOKEN + 'x', TOKEN)).toBe(false);
		expect(aiTokensMatch(null, TOKEN)).toBe(false);
		expect(aiTokensMatch(TOKEN, '')).toBe(false);
	});
});

describe('AI rate limiter', () => {
	it('allows up to the limit then reports retry-after', () => {
		let now = 1000;
		const limiter = createAiRateLimiter(2, { now: () => now, windowMs: 60_000 });
		expect(limiter.check('ip').allowed).toBe(true);
		expect(limiter.check('ip').allowed).toBe(true);
		expect(limiter.check('ip')).toEqual({ allowed: false, retryAfterSeconds: 60 });
		now += 60_000;
		expect(limiter.check('ip').allowed).toBe(true);
	});

	it('limit 0 disables limiting', () => {
		const limiter = createAiRateLimiter(0);
		for (let i = 0; i < 10; i += 1) expect(limiter.check('ip').allowed).toBe(true);
	});
});

describe('guardAiRequest', () => {
	function enable(extra: Record<string, string> = {}) {
		Object.assign(env, { AI_API_ENABLED: 'true', AI_API_TOKEN: TOKEN, ...extra });
	}

	it('answers 404 when disabled, so the route looks absent', async () => {
		const response = guardAiRequest(event({ Authorization: `Bearer ${TOKEN}` }));
		expect(response?.status).toBe(404);
	});

	it('answers 401 for a missing or wrong token', async () => {
		enable();
		const missing = guardAiRequest(event());
		expect(missing?.status).toBe(401);
		expect(missing?.headers.get('WWW-Authenticate')).toContain('Bearer');
		const wrong = guardAiRequest(event({ Authorization: 'Bearer nope' }));
		expect(wrong?.status).toBe(401);
	});

	it('allows a valid token and enforces the optional IP allowlist', async () => {
		enable({ AI_API_ALLOWED_IPS: '10.0.0.1' });
		const blockedIp = guardAiRequest(event({ Authorization: `Bearer ${TOKEN}` }, '10.0.0.9'));
		expect(blockedIp?.status).toBe(403);
		const allowed = guardAiRequest(event({ Authorization: `Bearer ${TOKEN}` }, '10.0.0.1'));
		expect(allowed).toBeNull();
	});

	it('enforces the per-minute rate limit', async () => {
		enable({ AI_API_RATE_LIMIT_PER_MINUTE: '1' });
		const headers = { Authorization: `Bearer ${TOKEN}` };
		expect(guardAiRequest(event(headers, '10.9.9.9'))).toBeNull();
		const limited = guardAiRequest(event(headers, '10.9.9.9'));
		expect(limited?.status).toBe(429);
		expect(limited?.headers.get('Retry-After')).toBeTruthy();
	});
});

describe('AI responses', () => {
	it('sets no-store / noindex security headers', async () => {
		const response = aiJson({ ok: true });
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(response.headers.get('X-Robots-Tag')).toContain('noindex');
		expect(await response.json()).toEqual({ ok: true });
	});

	it('wraps errors consistently', async () => {
		const response = aiError(403, 'Forbidden');
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({ error: 'Forbidden' });
	});
});
