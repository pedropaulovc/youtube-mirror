import { STORE_RETRY_CONFIG } from "../constants";
import { descriptionChunks, videoPostText } from "../content";
import type { VideoItem } from "../types";
import type { MirrorContext } from "./context";

/**
 * Mirror a video: a root post with the title + an external link card (thumbnail
 * → YouTube watch URL), followed by the description as a threaded self-reply chain.
 */
export async function mirrorVideo(video: VideoItem, ctx: MirrorContext): Promise<void> {
	const result = await ctx.step.do(`post-video-${video.id}`, async () => {
		// Check inside the step so a replay of `store-*` after a partial write never
		// short-circuits on `mirrored:*` before `store-*` finishes.
		const existing = await ctx.getMirrored(ctx.channelId, video.id);
		if (existing) return null;

		const client = await ctx.getClient(ctx.channelConfig, "main");
		const external = await ctx.buildVideoCard(client, video);
		const chunks = [videoPostText(video), ...descriptionChunks(video)];
		return ctx.postChain(
			client,
			chunks,
			new Date(video.publishedAt),
			{ channelId: ctx.channelId, itemId: video.id },
			{ external },
		);
	});
	// Guard against already-mirrored items or replay of a previously void post step.
	if (!result) return;

	await ctx.step.do(`store-video-${video.id}`, STORE_RETRY_CONFIG, () =>
		ctx.storeMirrored(ctx.channelId, video.id, "video", result, "main"),
	);
}
