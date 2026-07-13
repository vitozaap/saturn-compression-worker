import { Pool, type PoolConfig } from "pg"
import { env } from "../config/env"
import Redis from "ioredis"
export const pool = new Pool({
    connectionString: env.DATABASE_URL,
    max: 2,
    idleTimeoutMillis: 30_000,
})

// BullMQ requires maxRetriesPerRequest: null on the connection it uses: it runs
// blocking commands (BRPOPLPUSH) to wait for jobs, and ioredis would otherwise
// abort them after N retries. BullMQ throws at startup if this isn't set.
export const workerQeueConn = new Redis(env.WORKER_QUEUE_URL, {
    maxRetriesPerRequest: null,
})

export const statusQeueConn = new Redis(env.STATUS_QUEUE_URL)

