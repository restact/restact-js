// The values of the shared flag a pool worker blocks on in the import bridge (ADR 0003). A reply is 1; a stop is 2, so
// a worker woken to be ended never mistakes it for a reply.
export const REPLY = 1;
export const STOP = 2;
