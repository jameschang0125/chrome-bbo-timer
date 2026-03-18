/**
 * Overlay — Compass-rose timer display rendered as a fixed-position overlay.
 * Draggable with position persisted to localStorage.
 */
class Overlay {
  static STORAGE_KEY = 'bbo-timer-pos';

  constructor() {
    this._el = null;
    this._cells = {};
    this._expandBtn = null;
    this._debugBtn = null;
    this._popup = null;
    this._popupTitle = null;
    this._popupMeta = null;
    this._popupList = null;
    this._debugPanel = null;
    this._debugSummary = null;
    this._debugList = null;
    this._onReset = null;
    this._dragState = null;
    this._selectedSeat = null;
    this._showAllDeals = false;
    this._showDebug = false;
    this._state = {
      totals: TimerEngine.createElapsed(),
      currentDeal: TimerEngine.createElapsed(),
      actionElapsed: TimerEngine.createElapsed(),
      dealHistory: []
    };
    this._debugState = {
      hookAttached: false,
      wsHookAttached: false,
      latestPageState: null,
      recentEvents: []
    };
    this._outsideClickHandler = (e) => {
      if (!this._el || this._el.contains(e.target)) return;
      this._selectedSeat = null;
      this._showAllDeals = false;
      this._renderPopup();
    };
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
      const cell = document.createElement('button');
      cell.type = 'button';
      cell.className = `bbo-timer-cell bbo-timer-cell-${seat}`;
      cell.textContent = `${seat} 0:00`;
      cell.dataset.bboClickable = 'true';
      cell.addEventListener('click', (e) => {
        e.stopPropagation();
        this._showAllDeals = false;
        this._selectedSeat = this._selectedSeat === seat ? null : seat;
        this._renderPopup();
      });
      overlay.appendChild(cell);
      this._cells[seat] = cell;
    }

    const expandBtn = document.createElement('button');
    expandBtn.type = 'button';
    expandBtn.id = 'bbo-timer-expand';
    expandBtn.textContent = '+';
    expandBtn.title = 'Show all deals';
    expandBtn.dataset.bboClickable = 'true';
    expandBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this._selectedSeat = null;
      this._showAllDeals = !this._showAllDeals;
      this._renderPopup();
    });
    overlay.appendChild(expandBtn);

    const debugBtn = document.createElement('button');
    debugBtn.type = 'button';
    debugBtn.id = 'bbo-timer-debug-toggle';
    debugBtn.textContent = 'D';
    debugBtn.title = 'Toggle debug';
    debugBtn.dataset.bboClickable = 'true';
    debugBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this._showDebug = !this._showDebug;
      this._renderDebugPanel();
    });
    overlay.appendChild(debugBtn);

    const resetBtn = document.createElement('button');
    resetBtn.id = 'bbo-timer-reset';
    resetBtn.textContent = 'RST';
    resetBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (this._onReset) this._onReset();
    });
    overlay.appendChild(resetBtn);

    const popup = document.createElement('div');
    popup.id = 'bbo-timer-popup';
    popup.hidden = true;
    popup.dataset.bboClickable = 'true';

    const popupTitle = document.createElement('div');
    popupTitle.className = 'bbo-timer-popup-title';
    popup.appendChild(popupTitle);

    const popupMeta = document.createElement('div');
    popupMeta.className = 'bbo-timer-popup-meta';
    popup.appendChild(popupMeta);

    const popupList = document.createElement('div');
    popupList.className = 'bbo-timer-popup-list';
    popup.appendChild(popupList);

    const popupCopyBtn = document.createElement('button');
    popupCopyBtn.className = 'bbo-timer-popup-copy';
    popupCopyBtn.textContent = 'Copy';
    popupCopyBtn.dataset.bboClickable = 'true';
    popupCopyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const text = this._buildPopupText();
      navigator.clipboard.writeText(text).then(() => {
        popupCopyBtn.textContent = 'Copied!';
        setTimeout(() => { popupCopyBtn.textContent = 'Copy'; }, 1500);
      }).catch(() => {
        popupCopyBtn.textContent = 'Failed';
        setTimeout(() => { popupCopyBtn.textContent = 'Copy'; }, 1500);
      });
    });
    popup.appendChild(popupCopyBtn);

    overlay.appendChild(popup);

    const debugPanel = document.createElement('div');
    debugPanel.id = 'bbo-timer-debug';
    debugPanel.hidden = true;
    debugPanel.dataset.bboClickable = 'true';

    const debugSummary = document.createElement('div');
    debugSummary.className = 'bbo-timer-debug-summary';
    debugPanel.appendChild(debugSummary);

    const debugList = document.createElement('div');
    debugList.className = 'bbo-timer-debug-list';
    debugPanel.appendChild(debugList);

    overlay.appendChild(debugPanel);

    this._el = overlay;
    this._expandBtn = expandBtn;
    this._debugBtn = debugBtn;
    this._popup = popup;
    this._popupTitle = popupTitle;
    this._popupMeta = popupMeta;
    this._popupList = popupList;
    this._debugPanel = debugPanel;
    this._debugSummary = debugSummary;
    this._debugList = debugList;
    this._restorePosition();
    this._initDrag();
    document.body.appendChild(overlay);
    document.addEventListener('mousedown', this._outsideClickHandler);
  }

  /**
   * Remove the overlay from the DOM.
   */
  unmount() {
    if (this._el && this._el.parentNode) {
      this._el.parentNode.removeChild(this._el);
    }
    document.removeEventListener('mousedown', this._outsideClickHandler);
    this._el = null;
    this._cells = {};
    this._expandBtn = null;
    this._debugBtn = null;
    this._popup = null;
    this._popupTitle = null;
    this._popupMeta = null;
    this._popupList = null;
    this._debugPanel = null;
    this._debugSummary = null;
    this._debugList = null;
  }

  /**
   * Update displayed times, active highlight, and popup contents.
   * @param {{ totals: Record<string, number>, currentDeal: Record<string, number>, actionElapsed: Record<string, number>, dealHistory: Array<{label: string|null, elapsed: Record<string, number>}> }} state
   * @param {string|null} activeSeat
   */
  update(state, activeSeat) {
    this._state = state;

    for (const seat of TimerEngine.SEATS) {
      const cell = this._cells[seat];
      if (!cell) continue;
      const time = Overlay.formatTime(state.totals[seat] || 0);
      const actionTime = Overlay.formatTime(state.actionElapsed[seat] || 0);
      cell.textContent = `${seat} ${time} (${actionTime})`;
      cell.classList.toggle('active', seat === activeSeat);
    }

    this._renderPopup();
    this._renderDebugPanel();
  }

  /**
   * Update debug information shown in the optional debug panel.
   * @param {{ hookAttached: boolean, latestPageState: object|null, recentEvents: Array<{ts: string, type: string, source?: string, detail?: string}> }} debugState
   */
  setDebugState(debugState) {
    this._debugState = debugState;
    this._renderDebugPanel();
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
      if (e.target.closest('[data-bbo-clickable="true"]')) return;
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

  /** @private */
  _renderPopup() {
    if (!this._popup) {
      return;
    }

    this._expandBtn.textContent = this._showAllDeals ? '-' : '+';
    this._expandBtn.title = this._showAllDeals ? 'Hide all deals' : 'Show all deals';

    if (!this._selectedSeat && !this._showAllDeals) {
      if (this._popup) this._popup.hidden = true;
      return;
    }

    const deals = this._state.dealHistory;
    this._popup.hidden = false;
    this._popupMeta.textContent = `${deals.length} deal${deals.length === 1 ? '' : 's'}`;
    this._popupList.replaceChildren();

    if (!deals.length) {
      const empty = document.createElement('div');
      empty.className = 'bbo-timer-popup-empty';
      empty.textContent = 'No completed deals yet';
      this._popupList.appendChild(empty);
      return;
    }

    if (this._showAllDeals) {
      this._renderAllDealsPopup(deals);
      return;
    }

    const seat = this._selectedSeat;
    const total = this._state.totals[seat] || 0;
    this._popupTitle.textContent = `${seat} ${Overlay.formatTime(total)}`;

    // Current deal (in progress)
    const curRow = document.createElement('div');
    curRow.className = 'bbo-timer-popup-row';
    const curLabel = document.createElement('span');
    curLabel.className = 'bbo-timer-popup-label';
    curLabel.textContent = 'Now -';
    curRow.appendChild(curLabel);
    const curValue = document.createElement('span');
    curValue.className = 'bbo-timer-popup-value';
    curValue.textContent = Overlay.formatTime(this._state.currentDeal[seat] || 0);
    curRow.appendChild(curValue);
    this._popupList.appendChild(curRow);

    for (const deal of deals) {
      const row = document.createElement('div');
      row.className = 'bbo-timer-popup-row';

      const label = document.createElement('span');
      label.className = 'bbo-timer-popup-label';
      label.textContent = deal.label ? `${deal.label} -` : '';
      row.appendChild(label);

      const value = document.createElement('span');
      value.className = 'bbo-timer-popup-value';
      value.textContent = Overlay.formatTime(deal.elapsed[seat] || 0);
      row.appendChild(value);

      this._popupList.appendChild(row);
    }
  }

  /** @private */
  _renderAllDealsPopup(deals) {
    this._popupTitle.textContent = 'All Seats';

    const header = document.createElement('div');
    header.className = 'bbo-timer-popup-row bbo-timer-popup-row-all bbo-timer-popup-row-header';

    const labelHeader = document.createElement('span');
    labelHeader.className = 'bbo-timer-popup-label';
    header.appendChild(labelHeader);

    for (const seat of TimerEngine.SEATS) {
      const seatHeader = document.createElement('span');
      seatHeader.className = 'bbo-timer-popup-value';
      seatHeader.textContent = seat;
      header.appendChild(seatHeader);
    }

    this._popupList.appendChild(header);

    // Current deal (in progress)
    const curRow = document.createElement('div');
    curRow.className = 'bbo-timer-popup-row bbo-timer-popup-row-all';
    const curLabel = document.createElement('span');
    curLabel.className = 'bbo-timer-popup-label';
    curLabel.textContent = 'Now';
    curRow.appendChild(curLabel);
    for (const seat of TimerEngine.SEATS) {
      const cv = document.createElement('span');
      cv.className = 'bbo-timer-popup-value';
      cv.textContent = Overlay.formatTime(this._state.currentDeal[seat] || 0);
      curRow.appendChild(cv);
    }
    this._popupList.appendChild(curRow);

    for (const deal of deals) {
      const row = document.createElement('div');
      row.className = 'bbo-timer-popup-row bbo-timer-popup-row-all';

      const label = document.createElement('span');
      label.className = 'bbo-timer-popup-label';
      label.textContent = deal.label || '';
      row.appendChild(label);

      for (const seat of TimerEngine.SEATS) {
        const value = document.createElement('span');
        value.className = 'bbo-timer-popup-value';
        value.textContent = Overlay.formatTime(deal.elapsed[seat] || 0);
        row.appendChild(value);
      }

      this._popupList.appendChild(row);
    }
  }

  /** @private */
  _buildPopupText() {
    const deals = this._state.dealHistory;
    const ft = Overlay.formatTime;
    const seats = TimerEngine.SEATS;

    if (this._showAllDeals) {
      const pad = (s, n) => s.padStart(n);
      const lines = [`     ${seats.map((s) => pad(s, 6)).join('')}`];
      const curTimes = seats.map((s) => pad(ft(this._state.currentDeal[s] || 0), 6)).join('');
      lines.push(`Now  ${curTimes}`);
      for (const deal of deals) {
        const label = (deal.label || '').padEnd(4);
        const times = seats.map((s) => pad(ft(deal.elapsed[s] || 0), 6)).join('');
        lines.push(`${label} ${times}`);
      }
      const totals = seats.map((s) => pad(ft(this._state.totals[s] || 0), 6)).join('');
      lines.push(`Tot  ${totals}`);
      return lines.join('\n');
    }

    if (this._selectedSeat) {
      const seat = this._selectedSeat;
      const lines = [`${seat} ${ft(this._state.totals[seat] || 0)}`];
      lines.push(`Now - ${ft(this._state.currentDeal[seat] || 0)}`);
      for (const deal of deals) {
        const label = deal.label || '';
        lines.push(`${label ? label + ' - ' : ''}${ft(deal.elapsed[seat] || 0)}`);
      }
      return lines.join('\n');
    }

    return '';
  }

  /** @private */
  _renderDebugPanel() {
    if (!this._debugPanel) return;

    this._debugBtn.classList.toggle('active', this._showDebug);
    this._debugPanel.hidden = !this._showDebug;
    if (!this._showDebug) {
      return;
    }

    this._debugSummary.textContent = this._getDebugSummaryLines().join('\n');

    this._debugList.replaceChildren();
    for (const event of this._debugState.recentEvents) {
      const row = document.createElement('div');
      row.className = 'bbo-timer-debug-row';
      row.textContent = `${event.ts} ${event.source || 'content'} ${event.type}${event.detail ? ` ${event.detail}` : ''}`;
      this._debugList.appendChild(row);
    }

    if (!this._copyBtn) {
      const copyBtn = document.createElement('button');
      copyBtn.className = 'bbo-timer-debug-copy';
      copyBtn.textContent = 'Copy Log';
      copyBtn.dataset.bboClickable = 'true';
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const text = this._buildDebugText();
        navigator.clipboard.writeText(text).then(() => {
          copyBtn.textContent = 'Copied!';
          setTimeout(() => { copyBtn.textContent = 'Copy Log'; }, 1500);
        }).catch(() => {
          copyBtn.textContent = 'Failed';
          setTimeout(() => { copyBtn.textContent = 'Copy Log'; }, 1500);
        });
      });
      this._copyBtn = copyBtn;
      this._debugPanel.appendChild(copyBtn);
    }
  }

  /** @private */
  static _seatLabel(id) {
    return id !== null && id !== undefined ? (TimerEngine.SEATS[id] || '?') : '-';
  }

  /** @private */
  _getDebugSummaryLines() {
    const latest = this._debugState.latestPageState;
    const sl = Overlay._seatLabel;
    return [
      `ws: ${this._debugState.wsHookAttached ? 'yes' : 'no'}`,
      `deal hook: ${this._debugState.hookAttached ? 'yes' : 'no'}`,
      `table: ${latest?.tableActive === false ? 'inactive' : 'active'}`,
      `ws frames: ${latest?.wsInCount ?? 0}/${latest?.wsOutCount ?? 0}`,
      `tableKey: ${latest?.tableKey ?? '-'}`,
      `dealKey: ${latest?.dealKey ?? '-'}`,
      `board: ${latest?.boardNumber ?? '-'}`,
      `turn: ${latest?.whosTurn ?? '-'}`,
      `decl: ${latest?.declarer ?? '-'} (${sl(latest?.declarer)})`,
      `dummy: ${latest?.dummy ?? '-'} (${sl(latest?.dummy)})`,
      `contract: ${latest?.dealDumpContract ?? '-'}`,
      `trick: ${latest?.currentTrick ?? '-'}`,
      `---`,
      `deal tags: ${latest?.dealDumpTags ?? '-'}`,
      `deal attrs: ${latest?.dealDumpAttrs ?? '-'}`,
      `all attr names: ${latest?.dealDumpAttrNames ?? '-'}`
    ];
  }

  /** @private */
  _buildDebugText() {
    const lines = [
      '=== BBO Timer Debug ===',
      ...this._getDebugSummaryLines(),
      '',
      '=== Events ==='
    ];
    for (const event of this._debugState.recentEvents) {
      lines.push(`${event.ts} ${event.source || 'content'} ${event.type}${event.detail ? ` ${event.detail}` : ''}`);
    }
    return lines.join('\n');
  }
}
