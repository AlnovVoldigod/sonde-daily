import { Hono } from 'hono';
import type { UiResponse } from '@devvit/web/shared';
import { context } from '@devvit/web/server';
import { createDailyPost, type CreatedDailyPost } from '../core/post.ts';

export type MenuDeps = {
  createPost: () => Promise<CreatedDailyPost>;
  getSubredditName: () => string;
};

export function buildPostNavigateUrl(
  created: Pick<CreatedDailyPost, 'postId' | 'url' | 'permalink'>,
  subredditName: string
): string {
  if (created.url && /^https?:\/\//i.test(created.url)) {
    return created.url;
  }
  if (created.permalink && created.permalink.startsWith('/')) {
    return `https://www.reddit.com${created.permalink}`;
  }
  const cleanId = created.postId.replace(/^t3_/, '');
  return `https://www.reddit.com/r/${subredditName}/comments/${cleanId}`;
}

export function createMenuRouter(
  deps: MenuDeps = {
    createPost: () => createDailyPost({ force: true }),
    getSubredditName: () => context.subredditName,
  }
): Hono {
  const router = new Hono();

  router.post('/post-create', async (c) => {
    try {
      const created = await deps.createPost();
      const navigateTo = buildPostNavigateUrl(
        created,
        deps.getSubredditName()
      );

      return c.json<UiResponse>(
        {
          navigateTo,
        },
        200
      );
    } catch (error) {
      console.error('Error creating daily SONDE post:', error);
      // Devvit client suppresses UiResponse toasts on non-2xx HTTP status codes
      return c.json<UiResponse>(
        {
          showToast: "Failed to create today's SONDE box",
        },
        200
      );
    }
  });

  return router;
}

export const menu = createMenuRouter();
