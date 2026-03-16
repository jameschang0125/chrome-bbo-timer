/**
 * Overlay — Compass-rose timer display rendered as a fixed-position overlay.
 * Draggable with position persisted to localStorage.
 */
class Overlay {
  static STORAGE_KEY = 'bbo-timer-pos';

  constructor() {
    this._el = null;
    this._cells = {};
    this._onReset = null;
    this._dragState = null;
  }

  /**
   * Set a callback for when the reset button is clicked.
   * @param {() => void} fn
   */
  onReset(fn) {
    this._onReset = fn;
  }

  /**
   * Build and inject the overlay into the DOM.
   */
  mount() {
    if (this._el) return;

    const overlay = document.createElement('div');
    overlay.id = 'bbo-timer-overlay';

    for (const seat of TimerEngine.SEATS) {
      const cell = document.createElement('div');
      cell.className = `bbo-timer-cell bbo-timer-cell-${seat}`;
      cell.textContent = `${seat} 0:00`;
      overlay.appendChild(cell);
      this._cells[seat] = cell;
    }

    const resetBtn = document.createElement('button');
    resetBtn.id = 'bbo-timer-reset';
    resetBtn.textContent = 'RST';
    resetBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this._onReset) this._onReset();
    });
    overlay.appendChild(resetBtn);

    this._el = overlay;
    this._restorePosition();
    this._initDrag();
    document.body.appendChild(overlay);
  }

  /**
   * Remove the overlay from the DOM.
   */
  unmount() {
    if (this._el && this._el.parentNode) {
      this._el.parentNode.removeChild(this._el);
    }
    this._el = null;
    this._cells = {};
  }

  /**
   * Update displayed times and active highlight.
   * @param {Record<string, number>} elapsed — ms per seat
   * @param {string|null} activeSeat
   */
  update(elapsed, activeSeat) {
    for (const seat of TimerEngine.SEATS) {
      const cell = this._cells[seat];
      if (!cell) continue;
      const time = Overlay.formatTime(elapsed[seat] || 0);
      cell.textContent = `${seat} ${time}`;
      cell.classList.toggle('active', seat === activeSeat);
    }
  }

  /**
   * Format milliseconds as M:SS or H:MM:SS.
   * @param {number} ms
   * @returns {string}
   */
  static formatTime(ms) {
    const totalSeconds = Math.floor(ms / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    const pad = (n) => String(n).padStart(2, '0');
    if (hours > 0) {
      return `${hours}:${pad(minutes)}:${pad(seconds)}`;
    }
    return `${minutes}:${pad(seconds)}`;
  }

  /** @private */
  _restorePosition() {
    try {
      const saved = localStorage.getItem(Overlay.STORAGE_KEY);
      if (saved) {
        const { top, left } = JSON.parse(saved);
        this._el.style.top = `${top}px`;
        this._el.style.left = `${left}px`;
      } else {
        this._el.style.top = '10px';
        this._el.style.right = '10px';
      }
    } catch {
      this._el.style.top = '10px';
      this._el.style.right = '10px';
    }
  }

  /** @private */
  _savePosition() {
    try {
      const rect = this._el.getBoundingClientRect();
      localStorage.setItem(Overlay.STORAGE_KEY, JSON.stringify({
        top: Math.round(rect.top),
        left: Math.round(rect.left)
      }));
    } catch { /* localStorage unavailable */ }
  }

  /** @private */
  _initDrag() {
    this._el.addEventListener('mousedown', (e) => {
      if (e.target.id === 'bbo-timer-reset') return;
      e.preventDefault();
      this._dragState = {
        startX: e.clientX,
        startY: e.clientY,
        origLeft: this._el.getBoundingClientRect().left,
        origTop: this._el.getBoundingClientRect().top
      };
      // Clear right positioning so left takes over
      this._el.style.right = '';
      this._el.classList.add('dragging');

      const onMove = (e) => {
        if (!this._dragState) return;
        const dx = e.clientX - this._dragState.startX;
        const dy = e.clientY - this._dragState.startY;
        this._el.style.left = `${this._dragState.origLeft + dx}px`;
        this._el.style.top = `${this._dragState.origTop + dy}px`;
      };

      const onUp = () => {
        this._el.classList.remove('dragging');
        this._dragState = null;
        this._savePosition();
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
      };

      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  }
}
