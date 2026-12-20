// Where the rate limits, daily gas budgets and wallet turns are kept.
//   MemoryStore  this server's memory. Only right when a single server runs.
//   RedisStore   an Upstash Redis database that every copy of the server shares. Needed on Vercel.
// If the shared store cannot be reached, requests are refused: spending without limits would be worse.
import { createHmac, randomUUID } from "node:crypto";
import { PolicyError } from "./policy";
import { DailyBudget, RateLimitError, RateLimiter, waitMessage, type Rule } from "./rate-limit";

const DAY = 86_400_000;
const GWEI = 1_000_000_000n;
/** How long a sent nonce is remembered. Public RPC servers can lag behind what was just sent. */
const NONCE_MEMORY_MS = 30_000;

export interface LimitStore {
  /** Counts one hit against every rule, or against none if any is full. Call the result to take the hit back. */
  take(...rules: Rule[]): Promise<() => Promise<void>>;
  /** Sets ETH aside from a payer's daily budget. Call the result with the real cost. */
  reserve(payer: string, amount: bigint, cap: bigint): Promise<(actual: bigint) => Promise<void>>;
  /** Runs `send` for one caller at a time per wallet. It gets the lowest safe nonce and returns the one it used. */
  inTurn<T>(wallet: string, send: (lowest: number) => Promise<{ nonce: number; result: T }>): Promise<T>;
}

export class MemoryStore implements LimitStore {
  private readonly limiter = new RateLimiter();
  private readonly budgets = new Map<string, DailyBudget>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly nonces = new Map<string, { nonce: number; at: number }>();

  async take(...rules: Rule[]) {
    const release = this.limiter.take(...rules);
    return async () => release();
  }

  async reserve(payer: string, amount: bigint, cap: bigint) {
    const budget = this.budgets.get(payer) ?? new DailyBudget();
    this.budgets.set(payer, budget);
    const settle = budget.reserve(amount, cap);
    return async (actual: bigint) => settle(actual);
  }

  inTurn<T>(wallet: string, send: (lowest: number) => Promise<{ nonce: number; result: T }>): Promise<T> {
    const turn = (this.queues.get(wallet) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const last = this.nonces.get(wallet);
      const { nonce, result } = await send(last && Date.now() - last.at < NONCE_MEMORY_MS ? last.nonce + 1 : 0);
      this.nonces.set(wallet, { nonce, at: Date.now() });
      return result;
    });
    this.queues.set(wallet, turn);
    return turn;
  }
}

export type RedisCommand = (args: (string | number)[]) => Promise<unknown>;

// Redis runs each script as one step, so two servers can never both take the last place.
// KEYS: one sorted set of hit times per rule. ARGV: hit id, now, then limit and window for each rule.
const TAKE = `
local now = tonumber(ARGV[2])
for i, key in ipairs(KEYS) do
  local limit, window = tonumber(ARGV[1 + i * 2]), tonumber(ARGV[2 + i * 2])
  redis.call('ZREMRANGEBYSCORE', key, '-inf', string.format('%.0f', now - window))
  local count = redis.call('ZCARD', key)
  if count >= limit then
    local at = string.format('%.0f', count - limit)
    local oldest = redis.call('ZRANGE', key, at, at, 'WITHSCORES')
    return { i, string.format('%.0f', tonumber(oldest[2]) + window - now) }
  end
end
for i, key in ipairs(KEYS) do
  redis.call('ZADD', key, ARGV[2], ARGV[1])
  redis.call('PEXPIRE', key, ARGV[2 + i * 2])
end
return { 0, '0' }`;

const RELEASE = `
for _, key in ipairs(KEYS) do redis.call('ZREM', key, ARGV[1]) end
return 1`;

// Amounts are in gwei, because wei would pass the largest whole number that Lua holds exactly.
const RESERVE = `
local used = tonumber(redis.call('GET', KEYS[1]) or '0')
if used + tonumber(ARGV[1]) > tonumber(ARGV[2]) then return 0 end
redis.call('INCRBY', KEYS[1], ARGV[1])
redis.call('PEXPIRE', KEYS[1], ARGV[3])
return 1`;

const UNLOCK = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`;

const gweiUp = (wei: bigint) => (wei + GWEI - 1n) / GWEI;

export class RedisStore implements LimitStore {
  private readonly clock: () => number;
  private readonly lockMs: number;
  private readonly maxWaitMs: number;

  /** Key names are hashed with `secret`, so the database never holds anyone's IP address. */
  constructor(
    private readonly command: RedisCommand,
    private readonly prefix: string,
    private readonly secret: string,
    { clock = Date.now, lockMs = 30_000, maxWaitMs = 20_000 } = {},
  ) {
    this.clock = clock;
    this.lockMs = lockMs;
    this.maxWaitMs = maxWaitMs;
  }

  async take(...rules: Rule[]) {
    const id = randomUUID(), keys = rules.map((rule) => this.name(rule.key));
    const answer = await this.run(TAKE, keys, [id, this.clock(), ...rules.flatMap((rule) => [rule.limit, rule.windowMs])]);
    const [full, wait] = (answer as unknown[]).map(Number);
    if (full > 0) throw new RateLimitError(rules[full - 1].message ?? waitMessage(wait), Math.ceil(wait / 1000));
    return () => this.tidy(() => this.run(RELEASE, keys, [id]));
  }

  async reserve(payer: string, amount: bigint, cap: bigint) {
    const now = this.clock(), day = Math.floor(now / DAY);
    const key = this.name(`budget:${payer}:${day}`), reserved = gweiUp(amount);
    const allowed = await this.run(RESERVE, [key], [reserved.toString(), (cap / GWEI).toString(), 2 * DAY]);
    if (Number(allowed) !== 1) throw DailyBudget.usedUp((day + 1) * DAY - now);
    let settled = false;
    return async (actual: bigint) => {
      if (settled) return;
      settled = true;
      // The key belongs to the day of the reservation, so a late correction never changes the next day.
      await this.tidy(() => this.command(["INCRBY", key, (gweiUp(actual) - reserved).toString()]));
    };
  }

  async inTurn<T>(wallet: string, send: (lowest: number) => Promise<{ nonce: number; result: T }>): Promise<T> {
    const lock = this.name(`lock:${wallet}`), memory = this.name(`nonce:${wallet}`), id = randomUUID();
    const giveUp = Date.now() + this.maxWaitMs;
    // The lock expires by itself, so a server that stops halfway cannot block the wallet for ever.
    while ((await this.command(["SET", lock, id, "NX", "PX", this.lockMs])) !== "OK") {
      if (Date.now() > giveUp) throw new RateLimitError("The server is busy. Try again soon.", 10);
      await new Promise((resolve) => setTimeout(resolve, 100 + Math.random() * 150));
    }
    try {
      const last = await this.command(["GET", memory]);
      const { nonce, result } = await send(last === null ? 0 : Number(last) + 1);
      await this.tidy(() => this.command(["SET", memory, nonce, "PX", NONCE_MEMORY_MS]));
      return result;
    } finally {
      await this.tidy(() => this.run(UNLOCK, [lock], [id]));
    }
  }

  private name(key: string): string {
    return `${this.prefix}:${createHmac("sha256", this.secret).update(key).digest("hex").slice(0, 40)}`;
  }

  private run(script: string, keys: string[], args: (string | number)[]): Promise<unknown> {
    return this.command(["EVAL", script, keys.length, ...keys, ...args]);
  }

  /** Clean-up must not turn a payment that worked into an error. Everything it would remove also expires. */
  private async tidy(work: () => Promise<unknown>): Promise<void> {
    await work().catch(() => {});
  }
}

/** Sends commands to Upstash over HTTPS. */
export function upstash(url: string, token: string, timeoutMs = 5_000): RedisCommand {
  return async (args) => {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(args.map(String)),
        cache: "no-store",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = (await response.json()) as { result?: unknown; error?: string };
      if (!response.ok || body.error || body.result === undefined) throw new Error(body.error ?? `status ${response.status}`);
      return body.result;
    } catch (error) {
      console.error(`The shared limit store failed: ${(error as Error).message}`);
      throw new PolicyError("The service is not available right now. Try again soon.", 503);
    }
  };
}

type Settings = Record<string, string | undefined>;

/** Picks the store for this server. Vercel's own Upstash integration uses the KV_ names. */
export function openStore(network: string, env: Settings): LimitStore {
  if (network === "local") return new MemoryStore();
  const url = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL;
  const token = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN;
  if (url && token && URL.canParse(url) && new URL(url).protocol === "https:") {
    return new RedisStore(upstash(url, token), `meridian:${network}`, token);
  }
  // Vercel runs several copies of the server, and each one would allow the full limits again.
  if (url || token || env.VERCEL) {
    console.error("The Upstash Redis settings are missing or wrong.");
    throw new PolicyError("The server is not set up for this network.", 503);
  }
  return new MemoryStore();
}
