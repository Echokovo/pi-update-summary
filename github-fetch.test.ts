import assert from "node:assert/strict";
import { test } from "node:test";
import { backoffMs, createGithubApiFetch, isRateLimited } from "./github-fetch.ts";

const URL = "https://api.github.com/repos/x/y/releases";

function response(status: number, headers: Record<string, string> = {}): Response {
	return new Response(null, { status, headers });
}

/** Resolves after the pending microtask/timer turn so the limiter has handed out its slots. */
async function settle(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 5));
}

test("sends no more requests at once than the cap allows", async () => {
	let inFlight = 0;
	let peak = 0;
	const fetcher = createGithubApiFetch({
		maxConcurrent: 2,
		now: () => 0,
		sleep: async () => {},
		fetch: async () => {
			inFlight++;
			peak = Math.max(peak, inFlight);
			await settle();
			inFlight--;
			return response(200);
		},
	});

	await Promise.all(Array.from({ length: 7 }, () => fetcher(URL)));

	assert.equal(peak, 2);
});

test("retries once after a 429 and returns the retried response", async () => {
	const waits: number[] = [];
	let calls = 0;
	const fetcher = createGithubApiFetch({
		now: () => 0,
		sleep: async (ms) => {
			waits.push(ms);
		},
		fetch: async () => (++calls === 1 ? response(429, { "retry-after": "2" }) : response(200)),
	});

	const res = await fetcher(URL);

	assert.equal(res.status, 200);
	assert.equal(calls, 2);
	assert.deepEqual(waits, [2000]);
});

test("retries once after a 403 with the quota exhausted", async () => {
	let calls = 0;
	const fetcher = createGithubApiFetch({
		now: () => 0,
		sleep: async () => {},
		fetch: async () => (++calls === 1 ? response(403, { "x-ratelimit-remaining": "0" }) : response(200)),
	});

	assert.equal((await fetcher(URL)).status, 200);
	assert.equal(calls, 2);
});

test("gives up after one retry instead of looping", async () => {
	let calls = 0;
	const fetcher = createGithubApiFetch({
		now: () => 0,
		sleep: async () => {},
		fetch: async () => {
			calls++;
			return response(429, { "retry-after": "1" });
		},
	});

	assert.equal((await fetcher(URL)).status, 429);
	assert.equal(calls, 2);
});

test("does not retry a 403 that still has quota left", async () => {
	let calls = 0;
	const fetcher = createGithubApiFetch({
		now: () => 0,
		sleep: async () => {},
		fetch: async () => {
			calls++;
			return response(403, { "x-ratelimit-remaining": "41" });
		},
	});

	assert.equal((await fetcher(URL)).status, 403);
	assert.equal(calls, 1);
});

test("falls back to a fixed wait when the response names no window", async () => {
	const waits: number[] = [];
	const fetcher = createGithubApiFetch({
		now: () => 0,
		sleep: async (ms) => {
			waits.push(ms);
		},
		fetch: async () => response(429),
	});

	await fetcher(URL);

	assert.deepEqual(waits, [5000]);
});

test("reports the rate limit instead of waiting out a window beyond the cap", async () => {
	let calls = 0;
	const fetcher = createGithubApiFetch({
		now: () => 0,
		sleep: async () => {
			throw new Error("should not sleep");
		},
		fetch: async () => {
			calls++;
			return response(429, { "retry-after": "900" });
		},
	});

	assert.equal((await fetcher(URL)).status, 429);
	assert.equal(calls, 1);
});

test("reads the reset time when Retry-After is absent", async () => {
	assert.equal(backoffMs(response(429, { "x-ratelimit-reset": "1600" }), 1_600_000 - 30_000), 30_000);
	assert.equal(backoffMs(response(429, { "retry-after": "45" })), 45_000);
	assert.equal(backoffMs(response(429, { "retry-after": "Wed, 21 Oct 2015 07:28:00 GMT" }), Date.parse("Wed, 21 Oct 2015 07:27:00 GMT")), 60_000);
	assert.equal(backoffMs(response(429)), null);
});

test("treats only 429 and an exhausted 403 as rate limited", () => {
	assert.equal(isRateLimited(response(429)), true);
	assert.equal(isRateLimited(response(403, { "x-ratelimit-remaining": "0" })), true);
	assert.equal(isRateLimited(response(403, { "x-ratelimit-remaining": "7" })), false);
	assert.equal(isRateLimited(response(404)), false);
});
