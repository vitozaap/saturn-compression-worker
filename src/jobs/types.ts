import type { ClaimedRow, FinalizeParams, MarkFailedParams } from "../config/types"

export type ProcessContext<C extends ClaimedRow> = {
    id: string
    claimed: C
    // The source, already downloaded by the runner.
    inputPath: string
    // Per-job temp dir, removed by the runner: write the output (and any
    // intermediate file) inside it.
    workDir: string
    reportProgress: (percent: number) => void
}

export type ProcessResult = {
    // Local file to upload; must live inside workDir.
    outputPath: string
    outputKey: string
    contentType: string
}

// What differs per queue. Everything else (claim guard, progress 0, temp
// files, download, upload, finalize/markFailed ordering, cleanup) lives in the
// runner.
export type JobProcessor<C extends ClaimedRow> = {
    // Guarded QUEUED/PROCESSING -> PROCESSING. null = already final, skip.
    claim(id: string): Promise<C | null>
    process(ctx: ProcessContext<C>): Promise<ProcessResult>
    finalize(params: FinalizeParams): Promise<void>
    markFailed(params: MarkFailedParams): Promise<void>
    // Text stored in the row's `error` column.
    errorMessage(err: unknown): string
}
