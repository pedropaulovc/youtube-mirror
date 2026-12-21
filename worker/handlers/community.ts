import { STORE_RETRY_CONFIG } from "../constants";
import { communityChunks, communityImages } from "../content";
import type { CommunityPostItem } from "../types";
import type { MirrorContext } from "./context";

/**
 * Mirror a community-tab post: text (+ poll rendered as text) as the root post
 * with up to 4 images embedded; overflow text becomes a threaded self-reply chain.
 */
export async function mirrorCommunity(post: CommunityPostItem, ctx: MirrorContext): Promise<void> {
	const result = await ctx.step.do(`post-community-${post.id}`, async () => {
		// Check inside the step so a replay of `store-*` after a partial write never
		// short-circuits on `mirrored:*` before `store-*` finishes.
		const existing = await ctx.getMirrored(ctx.channelId, post.id);
		if (existing) return null;

		const client = await ctx.getClient(ctx.channelConfig, "main");
		const images = await ctx.uploadImages(client, communityImages(post));
		const chunks = communityChunks(post);
		const createdAt = post.publishedAt ? new Date(post.publishedAt) : new Date();
		return ctx.postChain(
			client,
			chunks,
			createdAt,
			{ channelId: ctx.channelId, itemId: post.id },
			{ images: images.length > 0 ? images : undefined },
		);
	});
	// Guard against already-mirrored items or replay of a previously void post step.
	if (!result) return;

	await ctx.step.do(`store-community-${post.id}`, STORE_RETRY_CONFIG, () =>
		ctx.storeMirrored(ctx.channelId, post.id, "community", result, "main"),
	);
}
