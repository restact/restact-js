// #240: the one place a caller's AbortSignal is touched. Everything is taken from the prototypes at module load, so
// a value that fakes the tag, or a real signal whose own methods or getter were replaced, cannot throw out of a call
// or out of a timer. Web-standard APIs only.
const abortedGet = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;
const addListener = EventTarget.prototype.addEventListener;
const removeListener = EventTarget.prototype.removeEventListener;

// A brand check: the prototype's getter throws a TypeError on anything that is not an AbortSignal of this realm, so
// a signal made in another realm (a `vm` context) is refused, and a polyfill must be in place before this loads.
export const notSignal = (s: unknown): boolean => {
  if (s === undefined) return false;
  try {
    abortedGet?.call(s);
    return abortedGet === undefined;
  } catch {
    return true;
  }
};

// Whether a checked signal has aborted; never throws.
export const isAborted = (s: AbortSignal | undefined): boolean => {
  if (s === undefined) return false;
  try {
    return abortedGet?.call(s) === true;
  } catch {
    return false;
  }
};

// Runs `fn` once at an abort and returns the function that removes the listener; neither throws.
export const onAbort = (s: AbortSignal | undefined, fn: () => void): (() => void) => {
  if (s === undefined) return () => {};
  try {
    addListener.call(s, "abort", fn, { once: true });
  } catch {
    return () => {};
  }
  return () => {
    try {
      removeListener.call(s, "abort", fn);
    } catch {}
  };
};
