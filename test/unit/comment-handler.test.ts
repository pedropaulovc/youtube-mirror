import { describe, it, expect } from "vitest";
import { STORE_RETRY_CONFIG } from "../../worker/constants";
import { mirrorComment } from "../../worker/handlers/comment";
import type { MirrorContext } from "../../worker/handlers/context";
import type { MirroredRecord } from "../../worker/types";
import { makeChannelConfig, makeComment, TEST_CHANNEL_ID } from "../helpers/factories";

// A minimal fake MirrorContext that records postChain/storeMirrored calls and runs
// the step body inline (so a throw inside the step propagates, as a retry would be
// triggered by in production).
function makeFakeCtx(mirrored: Record<string, MirroredRecord>, options?: { postStepResult?: unknown }) {
	const posts: { chunks: string[]; options?: Record<string, unknown> }[] = [];
	const stored: { itemId: string; account: string }[] = [];
	const steps: string[] = [];
	const stepConfigs = new Map<string, unknown>();
	const getMirroredCalls: string[] = [];
	const ctx = {
		channelId: TEST_CHANNEL_ID,
		channelConfig: makeChannelConfig(),
		step: {
			do: (name: string, cfgOrFn: unknown, maybeFn?: unknown) => {
				steps.push(name);
				if (typeof cfgOrFn !== "function") stepConfigs.set(name, cfgOrFn);
				if (options && "postStepResult" in options && name.startsWith("post-")) {
					return Promise.resolve(options.postStepResult);
				}
				const fn = (typeof cfgOrFn === "function" ? cfgOrFn : maybeFn) as () => Promise<unknown>;
				return fn();
			},
		},
		getMirrored: async (_cid: string, itemId: string) => {
			getMirroredCalls.push(itemId);
			return mirrored[itemId] ?? null;
		},
		getClient: async () => ({}),
		postChain: async (_client: unknown, chunks: string[], _d: Date, _lc: unknown, postOpts?: Record<string, unknown>) => {
			posts.push({ chunks, options: postOpts });
			return { uri: "at://did/app.bsky.feed.post/c", cid: "cidc", chainUris: [] };
		},
		storeMirrored: async (_cid: string, itemId: string, _kind: string, _r: unknown, account: string) => {
			stored.push({ itemId, account });
		},
	} as unknown as MirrorContext;
	return { ctx, posts, stored, steps, stepConfigs, getMirroredCalls };
}

const parentVideo: MirroredRecord = {
	bskyUri: "at://did/app.bsky.feed.post/vid",
	bskyCid: "cidvid",
	account: "main",
	kind: "video",
	createdAt: "2026-06-01T12:00:00Z",
};

describe("mirrorComment", () => {
	it("throws (so the step retries) when the parent is not yet mirrored", async () => {
		const comment = makeComment({ id: "c1", parentItemId: "missing-video" });
		const { ctx, posts, stored } = makeFakeCtx({});
		await expect(mirrorComment(comment, ctx)).rejects.toThrow(/not mirrored yet/);
		expect(posts).toHaveLength(0);
		expect(stored).toHaveLength(0);
	});

	it("skips work when the comment is already mirrored", async () => {
		const comment = makeComment({ id: "c2", parentItemId: "vid001" });
		const already: MirroredRecord = { ...parentVideo, kind: "comment" };
		const { ctx, posts } = makeFakeCtx({ vid001: parentVideo, c2: already });
		await mirrorComment(comment, ctx);
		expect(posts).toHaveLength(0);
	});

	it("routes a foreign commenter to the rt account with an @author prefix + facet", async () => {
		const comment = makeComment({ id: "c3", parentItemId: "vid001", isChannelOwner: false, authorDisplayName: "@viewer", authorChannelId: "UCviewer00000000000000ab" });
		const { ctx, posts, stored } = makeFakeCtx({ vid001: parentVideo });
		await mirrorComment(comment, ctx);
		expect(posts[0].chunks[0].startsWith("@viewer: ")).toBe(true);
		expect((posts[0].options?.firstChunkFacets as unknown[])?.length).toBe(1);
		expect(stored[0].account).toBe("rt");
	});

	it("routes a channel-owner comment to the main account with no prefix", async () => {
		const comment = makeComment({ id: "c4", parentItemId: "vid001", isChannelOwner: true, authorDisplayName: "Test Channel", authorChannelId: TEST_CHANNEL_ID, text: "Thanks!" });
		const { ctx, posts, stored, steps, stepConfigs } = makeFakeCtx({ vid001: parentVideo });
		await mirrorComment(comment, ctx);
		expect(posts[0].chunks[0]).toBe("Thanks!");
		expect(posts[0].options?.firstChunkFacets).toBeUndefined();
		expect(stored[0].account).toBe("main");
		expect(steps).toEqual(["post-comment-c4", "store-comment-c4"]);
		expect(stepConfigs.get("store-comment-c4")).toEqual(STORE_RETRY_CONFIG);
	});

	it("skips store step when replaying a void post step result", async () => {
		const comment = makeComment({ id: "c5", parentItemId: "vid001" });
		const { ctx, stored, steps, getMirroredCalls } = makeFakeCtx({ vid001: parentVideo }, { postStepResult: undefined });
		await mirrorComment(comment, ctx);
		expect(steps).toEqual(["post-comment-c5"]);
		expect(stored).toHaveLength(0);
		expect(getMirroredCalls).toEqual([]);
	});

	it("does not short-circuit store replay on an already-written mirrored record", async () => {
		const comment = makeComment({ id: "c6", parentItemId: "vid001" });
		const partialMirrored: MirroredRecord = { ...parentVideo, kind: "comment" };
		const postStepResult = { uri: "at://did/app.bsky.feed.post/c6", cid: "cidc6", chainUris: [] };
		const { ctx, stored, steps, getMirroredCalls } = makeFakeCtx({ vid001: parentVideo, c6: partialMirrored }, { postStepResult });
		await mirrorComment(comment, ctx);
		expect(getMirroredCalls).toEqual([]);
		expect(steps).toEqual(["post-comment-c6", "store-comment-c6"]);
		expect(stored).toEqual([{ itemId: "c6", account: "rt" }]);
	});
});
