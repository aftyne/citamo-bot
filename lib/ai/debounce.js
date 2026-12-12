export function createDebouncer({
  debounceMs = 2500,
  maxMessages = 8,
  maxWaitMs = 10_000,
  onFlush,
} = {}) {
  const buffers = new Map();
  let stopped = false;

  function clearTimers(entry) {
    if (entry.quietTimer) {
      clearTimeout(entry.quietTimer);
      entry.quietTimer = null;
    }
    if (entry.maxTimer) {
      clearTimeout(entry.maxTimer);
      entry.maxTimer = null;
    }
  }

  async function flush(key) {
    if (stopped) return;
    const entry = buffers.get(key);
    if (!entry || entry.inFlight || entry.items.length === 0) return;

    clearTimers(entry);
    const batch = entry.items.splice(0, entry.items.length);
    entry.inFlight = true;

    try {
      await onFlush(key, batch);
    } finally {
      entry.inFlight = false;
      if (stopped) {
        buffers.delete(key);
        return;
      }
      if (entry.items.length > 0) {
        queueMicrotask(() => {
          void flush(key);
        });
      } else {
        buffers.delete(key);
      }
    }
  }

  function hasOpenBuffer(key) {
    const entry = buffers.get(key);
    return Boolean(entry && !entry.inFlight && entry.items.length > 0);
  }

  function push(key, item) {
    if (stopped) return;
    let entry = buffers.get(key);
    if (!entry) {
      entry = { items: [], quietTimer: null, maxTimer: null, inFlight: false };
      buffers.set(key, entry);
    }

    if (entry.inFlight) {
      // Bound pending queue while a turn is already running.
      if (entry.items.length >= maxMessages) {
        entry.items.shift();
      }
      entry.items.push(item);
      return;
    }

    entry.items.push(item);

    if (entry.items.length >= maxMessages) {
      void flush(key);
      return;
    }

    if (entry.quietTimer) {
      clearTimeout(entry.quietTimer);
    }
    entry.quietTimer = setTimeout(() => {
      entry.quietTimer = null;
      void flush(key);
    }, debounceMs);
    entry.quietTimer.unref?.();

    if (!entry.maxTimer) {
      entry.maxTimer = setTimeout(() => {
        entry.maxTimer = null;
        void flush(key);
      }, maxWaitMs);
      entry.maxTimer.unref?.();
    }
  }

  function shutdown() {
    stopped = true;
    for (const entry of buffers.values()) {
      clearTimers(entry);
      entry.items.length = 0;
    }
    buffers.clear();
  }

  return {
    push,
    flush,
    hasOpenBuffer,
    shutdown,
    get size() {
      return buffers.size;
    },
  };
}
