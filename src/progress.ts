import type { Job } from "bullmq"

// ffmpeg reports twice a second; one update per second is plenty for a bar.
const MIN_INTERVAL_MS = 1000

// Contract with the API: job.updateProgress(n), n an integer in 0..100. BullMQ
// stores it on the job (late SSE joiners read it) and emits a 'progress' queue
// event that the API relays over SSE.
//
// Sends only when the integer percent changes, at most once per MIN_INTERVAL_MS.
// Capped at 99: "done" is the COMPLETED status, which only exists after the
// upload + finalize — 100% while still uploading would be a lie.
// Fire-and-forget: a Redis hiccup must never fail or slow down the encode.
export function createProgressReporter(job: Job): (percent: number) => void {
    let last = -1
    let lastAt = 0

    return (percent: number) => {
        const value = Math.min(99, Math.max(0, Math.floor(percent)))
        const now = Date.now()
        if (value === last) return
        if (last !== -1 && now - lastAt < MIN_INTERVAL_MS) return
        last = value
        lastAt = now
        job.updateProgress(value).catch((err) => {
            console.error(`updateProgress failed for job ${job.id}:`, err)
        })
    }
}
