import { reddit, redis, type Post } from '@devvit/web/server';
import { getPuzzleForDate, getTodayUtcDate } from '../puzzle.ts';

const POST_METADATA_TTL_SECONDS = 365 * 24 * 60 * 60;
const PUZZLE_AUDIT_TTL_SECONDS = 90 * 24 * 60 * 60;
const DAILY_LOCK_LEASE_SECONDS = 60;

export type CreateDailyPostOptions = {
  targetDate?: string;
  force?: boolean;
};

export type CreatedDailyPost = {
  post?: Post;
  postId: string;
  url?: string;
  permalink?: string;
  date: string;
  puzzleNumber: number;
  threadCommentId: string | null;
  alreadyExisted: boolean;
};

export async function createDailyPost(
  options: CreateDailyPostOptions = {}
): Promise<CreatedDailyPost> {
  const date = options.targetDate ?? getTodayUtcDate();
  const force = options.force === true;
  const puzzle = getPuzzleForDate(date);
  const numStr = String(puzzle.puzzleNumber).padStart(3, '0');
  const dailyKey = `daily_post:${date}`;

  let acquiredDailyLock = false;
  if (!force) {
    const lockResult = await redis.set(dailyKey, 'pending', {
      nx: true,
      expiration: new Date(Date.now() + DAILY_LOCK_LEASE_SECONDS * 1000),
    });
    if (lockResult !== 'OK') {
      const existingId = await redis.get(dailyKey);
      if (existingId && existingId !== 'pending') {
        return {
          postId: existingId,
          date,
          puzzleNumber: puzzle.puzzleNumber,
          threadCommentId: null,
          alreadyExisted: true,
        };
      }
      throw new Error(`Daily post creation for ${date} is already in progress`);
    }
    acquiredDailyLock = true;
  }

  let post: Post;
  try {
    post = await reddit.submitCustomPost({
      title: `SONDE #${numStr} · ${date}`,
      postData: {
        date,
        num: puzzle.puzzleNumber,
      },
      textFallback: {
        text: "Play today's SONDE 5x5 optical deduction puzzle on Reddit.",
      },
    });
  } catch (error) {
    if (acquiredDailyLock) {
      try {
        await redis.del(dailyKey);
      } catch (delError) {
        console.warn('Failed to release daily post lock after error:', delError);
      }
    }
    throw error;
  }

  const postKey = `post:${post.id}`;
  const pzKey = `pz:${date}`;

  await Promise.all([
    redis.set(postKey, date, {
      expiration: new Date(Date.now() + POST_METADATA_TTL_SECONDS * 1000),
    }),
    redis.hSet(pzKey, {
      b: puzzle.encodedBoard,
      K: String(puzzle.k),
      A: String(puzzle.a),
      ep: String(puzzle.ep),
      par: String(puzzle.par),
      op: String(puzzle.op),
      v: '1',
    }),
    redis.expire(pzKey, PUZZLE_AUDIT_TTL_SECONDS),
    acquiredDailyLock
      ? redis.set(dailyKey, post.id, {
          expiration: new Date(Date.now() + PUZZLE_AUDIT_TTL_SECONDS * 1000),
        })
      : Promise.resolve(''),
  ]);

  let threadCommentId: string | null = null;
  try {
    const comment = await reddit.submitComment({
      id: post.id,
      text: [
        `**SONDE #${numStr} · Daily Results Thread**`,
        '',
        'Post your spoiler-free probe ring below using the **Post to Thread** button (or paste your copied result).',
        '',
        "*Please keep board layouts and mirror positions out of the comments so everyone can deduce today's box.*",
      ].join('\n'),
      runAs: 'APP',
    });
    threadCommentId = comment.id;

    try {
      await comment.distinguish(true);
    } catch (distinguishError) {
      console.warn(
        `Could not distinguish/sticky results thread comment ${comment.id}:`,
        distinguishError
      );
    }

    await redis.set(`thread:${post.id}`, comment.id, {
      expiration: new Date(Date.now() + POST_METADATA_TTL_SECONDS * 1000),
    });
  } catch (commentError) {
    console.warn(
      `Could not create results thread comment for post ${post.id}:`,
      commentError
    );
  }

  return {
    post,
    postId: post.id,
    url: post.url,
    permalink: post.permalink,
    date,
    puzzleNumber: puzzle.puzzleNumber,
    threadCommentId,
    alreadyExisted: false,
  };
}
