// Reconnect dampening for a `device_connection_superseded` close.
//
// That close means another live client claimed this device's one relay
// socket — a clone of this installation, most often. If that client is
// itself reconnecting, the two machines kill each other's socket in an
// endless ping-pong, resetting every pairwise E2EE session on each round.
// The countermeasure lives on the client because only the client knows it
// was superseded: the wait before the next reconnect follows an exponential
// series that never resets for the life of the process, so a genuine
// two-active fight decays into longer and longer stable windows instead of
// cycling at fixed cadence. Ordinary drops never touch the series — and the
// legitimate reclaim of a dead device's line is unaffected, because a dead
// client never reconnects at all.

const INITIAL_MS = 1000;
const CAP_MS = 5 * 60 * 1000;

export function createSupersedeBackoff({ random = Math.random } = {}) {
  let seriesMs = 0;
  return {
    /** Record one supersede close; the series grows and never resets. */
    record() {
      seriesMs = Math.min(Math.max(seriesMs * 2, INITIAL_MS), CAP_MS);
      return seriesMs;
    },
    /**
     * The jittered wait for the next reconnect — half to full of the series
     * value, so two instances restored from the same cloned state do not
     * reconnect in lockstep even after their series converge to the same
     * numbers. Zero when no supersede was ever recorded.
     */
    waitMs() {
      if (seriesMs <= 0) return 0;
      return Math.round(seriesMs * (0.75 + random() * 0.5));
    },
    get seriesMs() {
      return seriesMs;
    },
  };
}
