// ---------------------------------------------------------------------------
// EventEmitter: the on()/off()/listenerCount() contract.
// Subscribing the same function twice replaces the first subscription.
// Handler throws are logged and never stop the other handlers.
// ---------------------------------------------------------------------------

export class EventEmitter {
  constructor() {
    /** @type {Map<string, Map<Function, {fn:Function, once:boolean}>>} */
    this._handlers = new Map();
  }

  on(event, handler, opts = {}) {
    let set = this._handlers.get(event);
    if (!set) {
      set = new Map();
      this._handlers.set(event, set);
    }
    set.set(handler, { fn: handler, once: !!opts.once });
    return () => this.off(event, handler);
  }

  off(event, handler) {
    const set = this._handlers.get(event);
    if (!set) return false;
    if (handler === undefined) {
      this._handlers.delete(event);
      return true;
    }
    return set.delete(handler);
  }

  listenerCount(event) {
    return this._handlers.get(event)?.size || 0;
  }

  emit(event, ...args) {
    const set = this._handlers.get(event);
    if (!set) return;
    for (const entry of [...set.values()]) {
      try {
        entry.fn(...args);
      } catch (err) {
        console.error(`[JHGrid] handler for "${event}" threw:`, err);
      }
      if (entry.once) set.delete(entry.fn);
    }
  }

  removeAllListeners() {
    this._handlers.clear();
  }
}
