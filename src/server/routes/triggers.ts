import { Hono } from 'hono';
import type { OnAppInstallRequest, TriggerResponse } from '@devvit/web/shared';
import { context } from '@devvit/web/server';
import { createDailyPost } from '../core/post.ts';

export const triggers = new Hono();

triggers.post('/on-app-install', async (c) => {
  try {
    const input = await c.req.json<OnAppInstallRequest>();
    const { postId, date, puzzleNumber, alreadyExisted } =
      await createDailyPost({ force: false });

    return c.json<TriggerResponse>(
      {
        status: 'success',
        message: alreadyExisted
          ? `SONDE #${puzzleNumber} (${date}) already exists in r/${context.subredditName} (${postId}, trigger: ${input.type})`
          : `Created SONDE #${puzzleNumber} (${date}) in r/${context.subredditName} (${postId}, trigger: ${input.type})`,
      },
      200
    );
  } catch (error) {
    console.error('Error creating post on app install:', error);
    return c.json<TriggerResponse>(
      {
        status: 'error',
        message: 'Failed to create initial SONDE post',
      },
      400
    );
  }
});
