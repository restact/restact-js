// Numbers the pure option checkers and the scheduler share. No imports, so a module that needs one of them does not load
// the scheduler (and with it the runner and the generated glue).

export const MIN_QUEUED_BYTES = 16 * 1024 * 1024; // a 12 MiB input with a 2 MiB component fits an empty pool
