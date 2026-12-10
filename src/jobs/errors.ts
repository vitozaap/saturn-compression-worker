import { UnrecoverableError } from "bullmq"

// Problems with the file itself: retrying can't help, so it is an
// UnrecoverableError (BullMQ skips the remaining attempts and the runner marks
// the row FAILED right away). The message is shown to the user as is.
export class MediaError extends UnrecoverableError {}

export const INVALID_MEDIA = "O arquivo não é uma mídia válida."
