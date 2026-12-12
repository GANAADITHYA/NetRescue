(function (global) {
  'use strict';

  /**
   * Deterministic min-heap priority queue ordered by (time, seq).
   */
  class EventQueue {
    constructor() {
      this._heap = [];
    }

    get size() {
      return this._heap.length;
    }

    clear() {
      this._heap.length = 0;
    }

    peek() {
      return this._heap[0] || null;
    }

    push(event) {
      this._heap.push(event);
      this._bubbleUp(this._heap.length - 1);
    }

    pop() {
      if (!this._heap.length) return null;
      const top = this._heap[0];
      const last = this._heap.pop();
      if (this._heap.length) {
        this._heap[0] = last;
        this._sinkDown(0);
      }
      return top;
    }

    toArray() {
      return [...this._heap].sort((a, b) => a.time - b.time || a.seq - b.seq);
    }

    _less(a, b) {
      if (a.time !== b.time) return a.time < b.time;
      return a.seq < b.seq;
    }

    _bubbleUp(idx) {
      while (idx > 0) {
        const parent = (idx - 1) >> 1;
        if (this._less(this._heap[idx], this._heap[parent])) {
          const tmp = this._heap[idx];
          this._heap[idx] = this._heap[parent];
          this._heap[parent] = tmp;
          idx = parent;
        } else {
          break;
        }
      }
    }

    _sinkDown(idx) {
      const n = this._heap.length;
      while (true) {
        let smallest = idx;
        const left = idx * 2 + 1;
        const right = idx * 2 + 2;
        if (left < n && this._less(this._heap[left], this._heap[smallest])) {
          smallest = left;
        }
        if (right < n && this._less(this._heap[right], this._heap[smallest])) {
          smallest = right;
        }
        if (smallest === idx) break;
        const tmp = this._heap[idx];
        this._heap[idx] = this._heap[smallest];
        this._heap[smallest] = tmp;
        idx = smallest;
      }
    }
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { EventQueue };
  }
  global.NetRescue = global.NetRescue || {};
  global.NetRescue.EventQueue = EventQueue;
})(typeof window !== 'undefined' ? window : globalThis);
