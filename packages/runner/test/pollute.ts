// One polluted name for one synchronous read, then restored: nothing else in the process should see it.
export function polluted<T>(name: string, value: unknown, f: () => T): T {
  Object.defineProperty(Object.prototype, name, { configurable: true, writable: true, value });
  try {
    return f();
  } finally {
    delete (Object.prototype as unknown as Record<string, unknown>)[name];
  }
}

// The same across awaits, for a driver that reads after its first one.
export async function pollutedAsync<T>(
  name: string,
  value: unknown,
  f: () => Promise<T>,
): Promise<T> {
  Object.defineProperty(Object.prototype, name, { configurable: true, writable: true, value });
  try {
    return await f();
  } finally {
    delete (Object.prototype as unknown as Record<string, unknown>)[name];
  }
}
