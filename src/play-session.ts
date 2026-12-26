import { randomUUID } from "crypto";
import type { Socket } from "socket.io";
import type { createClient } from "redis";
import type { Signale } from "signale";

type RedisClient = ReturnType<typeof createClient>;

/** Must match the backend, which reads these hashes when a record is submitted. */
const PLAY_KEY = (playId: string) => `play:${playId}`;

const PLAY_TTL_SEC = 3 * 60 * 60;

/** Must match validate.ts in the backend, which rejects records outside these. */
const FILE_NAME = /^[a-z0-9]{1,255}$/;
const MAX_DIFFICULTY_SELECTION = 20;

const MIN_RATE = 0.5;
const MAX_RATE = 2;

const START_WINDOW_MS = 60 * 1000;
const MAX_STARTS_PER_WINDOW = 30;
const MAX_PENDING_TASKS = 32;

type Ack = (response: { ok: boolean; playId?: string }) => void;

const toAck = (value: unknown): Ack =>
  typeof value === "function" ? (value as Ack) : () => {};

const parseStart = (data: unknown) => {
  if (!data || typeof data !== "object") return null;
  const { fileName, difficultySelection, rate } = data as Record<
    string,
    unknown
  >;
  if (typeof fileName !== "string" || !FILE_NAME.test(fileName)) return null;
  if (
    typeof difficultySelection !== "number" ||
    !Number.isInteger(difficultySelection) ||
    difficultySelection < 1 ||
    difficultySelection > MAX_DIFFICULTY_SELECTION
  ) {
    return null;
  }
  if (
    typeof rate !== "number" ||
    !Number.isFinite(rate) ||
    rate < MIN_RATE ||
    rate > MAX_RATE
  ) {
    return null;
  }
  return { fileName, difficultySelection, rate };
};

const playIdOf = (data: unknown): string | null => {
  const playId = (data as { playId?: unknown } | null)?.playId;
  return typeof playId === "string" ? playId : null;
};

// Start limit
const starts = new Map<string, { count: number; resetAt: number }>();

setInterval(() => {
  const now = Date.now();
  for (const [userid, { resetAt }] of starts) {
    if (resetAt <= now) starts.delete(userid);
  }
}, START_WINDOW_MS).unref();

/** Counted per account, so reconnecting does not reset it. */
const takeStart = (userid: string): boolean => {
  const now = Date.now();
  const entry = starts.get(userid);
  if (!entry || entry.resetAt <= now) {
    starts.set(userid, { count: 1, resetAt: now + START_WINDOW_MS });
    return true;
  }
  if (entry.count >= MAX_STARTS_PER_WINDOW) return false;
  entry.count++;
  return true;
};

/**
 * Tracks one play per socket in Redis with server timestamps: start, pauses,
 * end and disconnects. The backend compares these with the submitted record.
 */
export const registerPlaySession = (
  socket: Socket,
  userid: string,
  client: RedisClient,
  signale: Signale,
) => {
  let active: string | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  let pending = 0;

  const serial = (task: () => Promise<void>) => {
    pending++;
    queue = queue
      .then(task)
      .catch((err) => signale.error(err))
      .finally(() => {
        pending--;
      });
    return queue;
  };

  const isBusy = () => pending >= MAX_PENDING_TASKS;

  /** Writing to an expired play would recreate its key without a TTL. */
  const hasPlay = async (key: string) => (await client.exists(key)) === 1;

  const closePause = async (key: string, now: number) => {
    const pausedAt = Number(await client.hGet(key, "pausedAt"));
    if (!pausedAt) return;
    await client.hIncrBy(key, "pausedMs", Math.max(now - pausedAt, 0));
    await client.hDel(key, "pausedAt");
  };

  const startPlay = async (
    play: NonNullable<ReturnType<typeof parseStart>>,
    reply: Ack,
  ) => {
    const now = Date.now();
    if (active && (await hasPlay(PLAY_KEY(active)))) {
      await client.hSet(PLAY_KEY(active), "abandonedAt", now);
    }
    const playId = randomUUID();
    const key = PLAY_KEY(playId);
    await client.hSet(key, {
      userid,
      fileName: play.fileName,
      difficultySelection: play.difficultySelection,
      rate: play.rate,
      startedAt: now,
      pausedMs: 0,
      pauses: 0,
    });
    await client.expire(key, PLAY_TTL_SEC);
    active = playId;
    reply({ ok: true, playId });
  };

  socket.on("play:start", (data: unknown, ack: unknown) => {
    const reply = toAck(ack);
    const play = parseStart(data);
    if (!play || isBusy() || !takeStart(userid)) {
      reply({ ok: false });
      return;
    }
    void serial(async () => {
      try {
        await startPlay(play, reply);
      } catch (err) {
        signale.error(err);
        reply({ ok: false });
      }
    });
  });

  socket.on("play:pause", (data: unknown) => {
    const playId = playIdOf(data);
    if (!playId || playId !== active || isBusy()) return;
    void serial(async () => {
      const key = PLAY_KEY(playId);
      if (!(await hasPlay(key))) return;
      if (await client.hExists(key, "pausedAt")) return;
      await client.hSet(key, "pausedAt", Date.now());
      await client.hIncrBy(key, "pauses", 1);
    });
  });

  socket.on("play:resume", (data: unknown) => {
    const playId = playIdOf(data);
    if (!playId || playId !== active || isBusy()) return;
    void serial(() => closePause(PLAY_KEY(playId), Date.now()));
  });

  socket.on("play:end", (data: unknown, ack: unknown) => {
    const reply = toAck(ack);
    const playId = playIdOf(data);
    if (!playId || playId !== active || isBusy()) {
      reply({ ok: false });
      return;
    }
    void serial(async () => {
      try {
        const now = Date.now();
        const key = PLAY_KEY(playId);
        if (!(await hasPlay(key))) {
          active = null;
          reply({ ok: false });
          return;
        }
        await closePause(key, now);
        await client.hSet(key, "endedAt", now);
        active = null;
        reply({ ok: true });
      } catch (err) {
        signale.error(err);
        reply({ ok: false });
      }
    });
  });

  socket.on("disconnect", () => {
    const playId = active;
    if (!playId) return;
    active = null;
    void serial(async () => {
      const key = PLAY_KEY(playId);
      if (await hasPlay(key)) {
        await client.hSet(key, "interruptedAt", Date.now());
      }
    });
  });
};
