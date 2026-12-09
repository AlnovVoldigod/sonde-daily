import { Hono } from 'hono';
import { createDailyPost } from '../core/post.ts';

export const scheduler = new Hono();

scheduler.post('/daily', async (c) => {
  try {
    const created = await createDailyPost({ force: false });
    console.log(
      `Scheduled daily SONDE post: #${created.puzzleNumber} (${created.date}) post=${created.postId} existed=${created.alreadyExisted} thread=${created.threadCommentId ?? 'none'}`
    );
    return c.json(
      {
        status: 'ok',
        postId: created.postId,
        date: created.date,
        puzzleNumber: created.puzzleNumber,
        alreadyExisted: created.alreadyExisted,
      },
      200
    );
  } catch (error) {
    console.error('Failed to create scheduled daily SONDE post:', error);
    return c.json(
      {
        status: 'error',
        message:
          error instanceof Error ? error.message : 'Failed to create daily post',
      },
      500
    );
  }
});
