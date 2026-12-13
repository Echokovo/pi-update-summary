import assert from "node:assert/strict";
import { test } from "node:test";
import { createGithubTokenResolver } from "./github-token.ts";

test("prefers GITHUB_TOKEN over gh", async () => {
	let ghCalls = 0;
	const resolve = createGithubTokenResolver({
		env: { GITHUB_TOKEN: "env-token" },
		runGh: async () => {
			ghCalls++;
			return "gh-token";
		},
	});

	assert.equal(await resolve(), "env-token");
	assert.equal(ghCalls, 0);
});

test("accepts GH_TOKEN, the other name gh reads", async () => {
	const resolve = createGithubTokenResolver({ env: { GH_TOKEN: "gh-env-token" }, runGh: async () => null });

	assert.equal(await resolve(), "gh-env-token");
});

test("falls back to gh auth token when nothing is exported", async () => {
	const resolve = createGithubTokenResolver({ env: {}, runGh: async () => "gh-token\n" });

	assert.equal(await resolve(), "gh-token");
});

test("asks gh once, even when several sources fetch at the same time", async () => {
	let ghCalls = 0;
	const resolve = createGithubTokenResolver({
		env: {},
		runGh: async () => {
			ghCalls++;
			return "gh-token";
		},
	});

	const [a, b, c] = await Promise.all([resolve(), resolve(), resolve()]);

	assert.deepEqual([a, b, c], ["gh-token", "gh-token", "gh-token"]);
	assert.equal(ghCalls, 1);
});

test("reports no token when gh is missing or logged out", async () => {
	const resolve = createGithubTokenResolver({ env: {}, runGh: async () => null });

	assert.equal(await resolve(), null);
});

test("ignores a whitespace-only result instead of sending an empty Authorization header", async () => {
	const resolve = createGithubTokenResolver({ env: { GITHUB_TOKEN: "   " }, runGh: async () => "  \n" });

	assert.equal(await resolve(), null);
});
