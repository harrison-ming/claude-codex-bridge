import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";

interface LockOwner {
  readonly token: string;
  readonly pid: number;
  readonly hostname: string;
  readonly sessionKey: string;
  readonly acquiredAt: string;
  readonly expiresAt: string;
}

export class SessionLockBusyError extends Error {
  readonly code = "SESSION_BUSY";

  constructor(
    readonly sessionKey: string,
    readonly ownerPid: number | undefined,
  ) {
    super(
      ownerPid === undefined
        ? `Session is already running: ${sessionKey}`
        : `Session is already running in process ${ownerPid}: ${sessionKey}`,
    );
    this.name = "SessionLockBusyError";
  }
}

export interface SessionLockOptions {
  readonly leaseMs?: number;
  readonly acquireTimeoutMs?: number;
  readonly retryDelayMs?: number;
}

export class SessionLockManager {
  private readonly leaseMs: number;
  private readonly acquireTimeoutMs: number;
  private readonly retryDelayMs: number;

  constructor(
    readonly lockRoot: string,
    options: SessionLockOptions = {},
  ) {
    this.leaseMs = options.leaseMs ?? 30_000;
    this.acquireTimeoutMs = options.acquireTimeoutMs ?? 750;
    this.retryDelayMs = options.retryDelayMs ?? 50;
  }

  async withLock<T>(sessionKey: string, operation: () => Promise<T>): Promise<T> {
    const lock = await this.acquire(sessionKey);
    try {
      return await operation();
    } finally {
      await lock.release();
    }
  }

  private async acquire(sessionKey: string): Promise<AcquiredLock> {
    await mkdir(this.lockRoot, { recursive: true, mode: 0o700 });
    const lockName = createHash("sha256").update(sessionKey).digest("hex");
    const lockPath = join(this.lockRoot, `${lockName}.lock`);
    const deadline = Date.now() + this.acquireTimeoutMs;

    while (true) {
      try {
        await mkdir(lockPath, { mode: 0o700 });
        return await this.initializeLock(lockPath, sessionKey);
      } catch (error: unknown) {
        if (!isAlreadyExists(error)) {
          throw error;
        }

        const owner = await readOwner(lockPath);
        if (owner === undefined) {
          const ageMs = await lockAgeMilliseconds(lockPath);
          if (ageMs === undefined) {
            continue;
          }
          if (ageMs < this.leaseMs) {
            if (Date.now() >= deadline) {
              throw new SessionLockBusyError(sessionKey, undefined);
            }
            await delay(this.retryDelayMs);
            continue;
          }
        }

        if (owner !== undefined && isOwnerAlive(owner)) {
          if (Date.now() >= deadline) {
            throw new SessionLockBusyError(sessionKey, owner.pid);
          }
          await delay(this.retryDelayMs);
          continue;
        }

        if (
          owner !== undefined &&
          owner.hostname !== hostname() &&
          Date.parse(owner.expiresAt) > Date.now()
        ) {
          throw new SessionLockBusyError(sessionKey, owner.pid);
        }

        const stalePath = `${lockPath}.stale-${randomUUID()}`;
        try {
          await rename(lockPath, stalePath);
          await rm(stalePath, { recursive: true, force: true });
        } catch (renameError: unknown) {
          if (!isNotFound(renameError) && !isAlreadyExists(renameError)) {
            throw renameError;
          }
        }

        if (Date.now() >= deadline) {
          throw new SessionLockBusyError(sessionKey, owner?.pid);
        }
      }
    }
  }

  private async initializeLock(
    lockPath: string,
    sessionKey: string,
  ): Promise<AcquiredLock> {
    const token = randomUUID();
    const acquiredAt = new Date().toISOString();
    const makeOwner = (): LockOwner => ({
      token,
      pid: process.pid,
      hostname: hostname(),
      sessionKey,
      acquiredAt,
      expiresAt: new Date(Date.now() + this.leaseMs).toISOString(),
    });

    await writeOwner(lockPath, makeOwner());
    const heartbeat = setInterval(() => {
      void writeOwner(lockPath, makeOwner()).catch(() => {
        // The owning turn still holds the in-memory lock. A failed heartbeat is
        // detected by PID liveness before another local process can reclaim it.
      });
    }, Math.max(1_000, Math.floor(this.leaseMs / 3)));
    heartbeat.unref();

    return {
      release: async () => {
        clearInterval(heartbeat);
        const owner = await readOwner(lockPath);
        if (owner?.token === token) {
          await rm(lockPath, { recursive: true, force: true });
        }
      },
    };
  }
}

interface AcquiredLock {
  release(): Promise<void>;
}

async function writeOwner(lockPath: string, owner: LockOwner): Promise<void> {
  const temporaryPath = join(lockPath, `.owner-${owner.token}.tmp`);
  await writeFile(temporaryPath, JSON.stringify(owner), {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temporaryPath, join(lockPath, "owner.json"));
}

async function readOwner(lockPath: string): Promise<LockOwner | undefined> {
  try {
    const text = await readFile(join(lockPath, "owner.json"), "utf8");
    const value = JSON.parse(text) as Partial<LockOwner>;
    if (
      typeof value.token !== "string" ||
      typeof value.pid !== "number" ||
      typeof value.hostname !== "string" ||
      typeof value.sessionKey !== "string" ||
      typeof value.acquiredAt !== "string" ||
      typeof value.expiresAt !== "string"
    ) {
      return undefined;
    }
    return value as LockOwner;
  } catch {
    return undefined;
  }
}

function isOwnerAlive(owner: LockOwner): boolean {
  if (owner.hostname !== hostname()) {
    return false;
  }

  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (error: unknown) {
    const code = errorCode(error);
    return code === "EPERM";
  }
}

function isAlreadyExists(error: unknown): boolean {
  return errorCode(error) === "EEXIST";
}

function isNotFound(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => {
    setTimeout(resolveDelay, milliseconds);
  });
}

async function lockAgeMilliseconds(
  lockPath: string,
): Promise<number | undefined> {
  try {
    const lockStat = await stat(lockPath);
    return Math.max(0, Date.now() - lockStat.mtimeMs);
  } catch (error: unknown) {
    if (isNotFound(error)) {
      return undefined;
    }
    throw error;
  }
}
