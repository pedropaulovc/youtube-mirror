import { describe, it, expect, vi } from "vitest";

// context.ts → bluesky.ts imports @atproto/api, which crashes on import in the
// Workers test isolate. Mock it (as the integration tests do).
vi.mock("@atproto/api", () => ({
	AtpAgent: function () {
		return {};
	},
	RichText: function (opts: { text: string }) {
		return { text: opts.text, facets: [], detectFacets: vi.fn() };
	},
}));

const { buildContext } = await import("../../worker/handlers/context");
import type { BlueskyClient } from "../../worker/bluesky";
import { makeChannelConfig, TEST_CHANNEL_ID } from "../helpers/factories";

// Minimal in-memory KV so postChain's resume marker persists across calls.
function fakeEnv() {
	const store = new Map<string, string>();
	const ops: Array<{ op: "get" | "put" | "delete"; key: string }> = [];
	const KV = {
		get: async (key: string, type?: string) => {
			ops.push({ op: "get", key });
			const v = store.get(key);
			if (v === undefined) return null;
			return type === "json" ? JSON.parse(v) : v;
		},
		put: async (key: string, val: string) => {
			ops.push({ op: "put", key });
			store.set(key, val);
		},
		delete: async (key: string) => {
			ops.push({ op: "delete", key });
			store.delete(key);
		},
	};
	return { env: { KV } as unknown as Env, store, ops };
}

describe("postChain idempotency", () => {
	it("does not re-post the root when a later segment fails and the step retries", async () => {
		const { env, store, ops } = fakeEnv();
		const ctx = buildContext(env, {} as never, TEST_CHANNEL_ID, makeChannelConfig());

		const calls: string[] = [];
		let failR2Once = true;
		const client = {
			createPost: async (text: string) => {
				calls.push(text);
				if (text === "r2" && failR2Once) {
					failR2Once = false;
					throw new Error("transient failure posting r2");
				}
				return { uri: `at://post/${text}`, cid: `cid-${text}` };
			},
		} as unknown as BlueskyClient;

		const chunks = ["root", "r1", "r2"];
		const logCtx = { channelId: TEST_CHANNEL_ID, itemId: "vidZ" };

		// First attempt fails on the final segment; root and r1 were persisted, r2 was not.
		await expect(ctx.postChain(client, chunks, new Date(), logCtx)).rejects.toThrow(/r2/);

		// Retry of the enclosing step: postChain resumes from the marker and skips
		// writing chain-progress after the final chunk.
		ops.length = 0;
		const result = await ctx.postChain(client, chunks, new Date(), logCtx);

		expect(calls.filter((c) => c === "root")).toHaveLength(1); // root posted exactly once
		expect(calls.filter((c) => c === "r1")).toHaveLength(1); // r1 not re-posted either
		expect(result.uri).toBe("at://post/root");
		expect(result.chainUris).toEqual(["at://post/r1", "at://post/r2"]);
		expect(ops).toEqual([{ op: "get", key: `chain-progress:${TEST_CHANNEL_ID}:vidZ` }]);
		expect(store.has(`chain-progress:${TEST_CHANNEL_ID}:vidZ`)).toBe(true);

		ops.length = 0;
		await ctx.storeMirrored(TEST_CHANNEL_ID, "vidZ", "video", result, "main");
		expect(ops).toEqual([
			{ op: "put", key: `recent:${TEST_CHANNEL_ID}:vidZ` },
			{ op: "put", key: `mirrored:${TEST_CHANNEL_ID}:vidZ` },
			{ op: "delete", key: `chain-progress:${TEST_CHANNEL_ID}:vidZ` },
		]);
		expect(store.has(`chain-progress:${TEST_CHANNEL_ID}:vidZ`)).toBe(false);
		expect(store.has(`recent:${TEST_CHANNEL_ID}:vidZ`)).toBe(true);
	});

	it("skips chain-progress KV operations for single-chunk posts", async () => {
		const { env, ops } = fakeEnv();
		const ctx = buildContext(env, {} as never, TEST_CHANNEL_ID, makeChannelConfig());
		const client = {
			createPost: async () => ({ uri: "at://post/only", cid: "cid-only" }),
		} as unknown as BlueskyClient;

		const result = await ctx.postChain(client, ["only"], new Date(), { channelId: TEST_CHANNEL_ID, itemId: "c1" });
		expect(result).toEqual({ uri: "at://post/only", cid: "cid-only", chainUris: [] });
		expect(ops).toEqual([]);
	});
});

describe("storeMirrored KV write minimization", () => {
	it("only writes recent: index keys for videos and skips chain-progress delete when absent", async () => {
		const { env, ops, store } = fakeEnv();
		const ctx = buildContext(env, {} as never, TEST_CHANNEL_ID, makeChannelConfig());

		await ctx.storeMirrored(TEST_CHANNEL_ID, "cmt1", "comment", { uri: "at://post/c", cid: "cid-c", chainUris: [] }, "rt");
		expect(ops).toEqual([{ op: "put", key: `mirrored:${TEST_CHANNEL_ID}:cmt1` }]);
		expect(store.has(`recent:${TEST_CHANNEL_ID}:cmt1`)).toBe(false);

		ops.length = 0;
		await ctx.storeMirrored(TEST_CHANNEL_ID, "post1", "community", { uri: "at://post/p", cid: "cid-p", chainUris: [] }, "main");
		expect(ops).toEqual([{ op: "put", key: `mirrored:${TEST_CHANNEL_ID}:post1` }]);
		expect(store.has(`recent:${TEST_CHANNEL_ID}:post1`)).toBe(false);

		ops.length = 0;
		await ctx.storeMirrored(TEST_CHANNEL_ID, "vid1", "video", { uri: "at://post/v", cid: "cid-v", chainUris: [] }, "main");
		expect(ops).toEqual([
			{ op: "put", key: `recent:${TEST_CHANNEL_ID}:vid1` },
			{ op: "put", key: `mirrored:${TEST_CHANNEL_ID}:vid1` },
		]);
		expect(store.has(`recent:${TEST_CHANNEL_ID}:vid1`)).toBe(true);
	});
});
