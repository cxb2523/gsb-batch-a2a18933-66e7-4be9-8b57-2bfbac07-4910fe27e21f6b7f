// ---------------------------------------------------------------------------
// DataManager: chunk cache + async fetch + prefetch.
//
// It knows nothing about themes or rendering — a theme switch never reaches
// this module, so no row is ever re-fetched, no chunk is dropped, and an
// in-flight fetch cannot repaint anything in stale colours (the renderer
// simply paints the next frame after the chunk arrives using the current
// theme).
// ---------------------------------------------------------------------------

export class DataManager {
  constructor(opts = {}) {
    this._fetch = opts.fetchData || null;
    this._chunkSize = Math.max(1, opts.chunkSize || 300);
    this._maxChunks = Math.max(1, opts.maxChunks || 50);
    /** @type {Map<number, Record<string, unknown>[]>} LRU: iteration order is recency */
    this._chunks = new Map();
    /** @type {Map<number, Promise<void>>} in-flight loads, deduped per chunk */
    this._loading = new Map();
    this.onChunkLoaded = null;
    this.onChunkError = null;
    // Monotonic generation: bump on setFetch()/clear() so an answer from a
    // superseded source is thrown away instead of poisoning the cache.
    this._generation = 0;
  }

  get chunkSize() { return this._chunkSize; }

  setFetch(fn) {
    this._fetch = fn;
    this.clear();
    this._generation += 1;
  }

  clear() {
    this._chunks.clear();
    this._loading.clear();
    this._generation += 1;
  }

  get cachedChunkCount() { return this._chunks.size; }
  get inFlightCount() { return this._loading.size; }

  _chunkIndex(rowIndex) {
    return Math.floor(rowIndex / this._chunkSize);
  }

  /**
   * The row, or null while its chunk is still loading. A null result also
   * kicks off the fetch for that chunk (cache miss path).
   */
  getRow(rowIndex) {
    if (rowIndex < 0 || !Number.isInteger(rowIndex)) return null;
    const ci = this._chunkIndex(rowIndex);
    const chunk = this._chunks.get(ci);
    if (chunk !== undefined) {
      // LRU touch.
      this._chunks.delete(ci);
      this._chunks.set(ci, chunk);
      return chunk[rowIndex - ci * this._chunkSize] ?? null;
    }
    this._loadChunk(ci);
    return null;
  }

  /** Returns the row only when its chunk is already resident, no fetch. */
  peekRow(rowIndex) {
    const ci = this._chunkIndex(rowIndex);
    const chunk = this._chunks.get(ci);
    return chunk ? (chunk[rowIndex - ci * this._chunkSize] ?? null) : undefined;
  }

  hasChunk(rowIndex) {
    return this._chunks.has(this._chunkIndex(rowIndex));
  }

  forEachLoaded(callback) {
    for (const [ci, chunk] of this._chunks) {
      const base = ci * this._chunkSize;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] !== undefined && chunk[i] !== null) callback(chunk[i], base + i);
      }
    }
  }

  /** Prefetch the chunks covering [startRow, endRow); never rejects. */
  prefetch(startRow, endRow) {
    if (startRow < 0) startRow = 0;
    if (endRow <= startRow) return;
    const first = this._chunkIndex(startRow);
    const last = this._chunkIndex(endRow - 1);
    for (let ci = first; ci <= last; ci++) {
      if (!this._chunks.has(ci) && !this._loading.has(ci)) this._loadChunk(ci);
    }
  }

  _evictIfNeeded() {
    while (this._chunks.size > this._maxChunks) {
      const oldest = this._chunks.keys().next().value;
      this._chunks.delete(oldest);
    }
  }

  _loadChunk(ci) {
    const existing = this._loading.get(ci);
    if (existing) return existing;
    if (!this._fetch) return null;
    const generation = this._generation;
    const promise = (async () => {
      let lastErr;
      // Up to three retries, as the architecture doc promises.
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const res = await this._fetch(ci, this._chunkSize);
          if (generation !== this._generation) return; // superseded
          const rows = (res && res.rows) || [];
          this._chunks.set(ci, rows);
          this._evictIfNeeded();
          this._loading.delete(ci);
          if (this.onChunkLoaded) this.onChunkLoaded();
          return;
        } catch (err) {
          lastErr = err;
        }
      }
      this._loading.delete(ci);
      if (this.onChunkError) this.onChunkError(lastErr, ci);
    })();
    this._loading.set(ci, promise);
    return promise;
  }
}

// ---------------------------------------------------------------------------
// LocalDataSource: turns an in-memory array (or a promise/function returning
// one) into the fetchMeta/fetchData pair the grid speaks.
// ---------------------------------------------------------------------------

export class LocalDataSource {
  constructor(data) {
    this._rows = [];
    this._ready = Promise.resolve(
      typeof data === 'function' ? data() : data
    ).then((rows) => {
      this._rows = Array.isArray(rows) ? rows : [];
      return this._rows;
    });
  }

  get ready() { return this._ready; }

  fetchMeta = async () => {
    const rows = await this._ready;
    const columns = rows.length ? Object.keys(rows[0]) : [];
    return { totalRows: rows.length, columns };
  };

  fetchData = async (page, size) => {
    await this._ready;
    const start = page * size;
    return { rows: this._rows.slice(start, start + size) };
  };

  getRows() { return this._rows; }
}
