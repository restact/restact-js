// The executor server's two memory ledgers over all its connections (ADR 0042 section 9): bytes received and not yet
// handed to the pool, and bytes queued on sockets that the client has not read. No node: import.
import { CAP } from "../../external/wire.ts";

export type Received = {
  readonly total: number;
  set(conn: object, bytes: number): boolean; // records the connection's figure; false when the total passes the maximum
  drop(conn: object): void;
};

export function createReceived(max: number): Received {
  const held = new Map<object, number>();
  let total = 0;
  return {
    get total() {
      return total;
    },
    set(conn, bytes) {
      total += bytes - (held.get(conn) ?? 0);
      held.set(conn, bytes);
      return total <= max;
    },
    drop(conn) {
      total -= held.get(conn) ?? 0;
      held.delete(conn);
    },
  };
}

// Section 9's lockstep bound: one frame of the largest size and 64 log frames.
export const UNSENT_PER_CONNECTION = CAP.done + 64 * CAP.log; // 67,372,288

export type UnsentEntry = {
  add(bytes: number): boolean; // false: the frame must not be sent, and nothing was recorded
  sent(bytes: number): void;
  finished(end: () => void): void; // the last frame is queued; end() is called if its bytes must make room
  drop(): void;
};
export type Unsent = { readonly total: number; entry(): UnsentEntry };

export function createUnsent(o: { perConnection: number; total: number }): Unsent {
  type Finished = { bytes(): number; evict(): void };
  const finished = new Set<Finished>(); // in the order they finished
  let total = 0;
  const entry = (): UnsentEntry => {
    let held = 0;
    let dropped = false;
    let end: (() => void) | undefined;
    const drop = () => {
      if (dropped) return;
      dropped = true;
      total -= held;
      held = 0;
      finished.delete(self);
    };
    const self: Finished = {
      bytes: () => held,
      // Dropped before end(), so the room is free whatever end() does.
      evict() {
        drop();
        end?.();
      },
    };
    return {
      add(bytes) {
        if (dropped || held + bytes > o.perConnection) return false;
        for (const f of finished) {
          if (total + bytes <= o.total) break;
          // One whose outcome has been read holds nothing, so ending it would free nothing.
          if (f !== self && f.bytes() > 0) f.evict();
        }
        if (total + bytes > o.total) return false;
        held += bytes;
        total += bytes;
        return true;
      },
      sent(bytes) {
        // A callback that runs after drop() must not take from what others hold.
        if (dropped) return;
        held -= bytes;
        total -= bytes;
      },
      finished(e) {
        if (dropped) return;
        end = e;
        finished.add(self);
      },
      drop,
    };
  };
  return {
    get total() {
      return total;
    },
    entry,
  };
}
