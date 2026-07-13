import { statusQeueConn } from "./connections"

export function publish(compressionId: string) {
    const channel = `compression:${compressionId}`
    // Best-effort SSE wake: swallow errors so a Redis hiccup can't turn into an
    // unhandled rejection that crashes the worker. publish() returns a promise.
    statusQeueConn.publish(channel, compressionId).catch((err) => {
        console.error(`publish failed for ${channel}:`, err)
    })
}