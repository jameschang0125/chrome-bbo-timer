/**
 * BBOObserver — Watches BBO's DOM to detect which player is active
 * and when a new board starts.
 *
 * Active player detection: BBO updates inline background/text colors on the
 * active player's .nameBarClass element. The exact colors vary by theme, so we
 * detect the one name bar whose colors differ from the others.
 *
 * New board detection: watches for .deal-end-panel appearance/disappearance.
 */
class BBOObserver {
  static ACTIVE_COLORS = [
    'rgb(255, 206, 0)',
    'rgb(204, 204, 154)'
  ];

  /**
   * Seat mapping: BBO renders 4 .nameBarClass elements.
   * Their order corresponds to relative positions around the table.
   * The mapping depends on which seat the viewer is sitting in.
   * BBO always renders: bottom=viewer, left=LHO, top=partner, right=RHO.
   * We map by position: index 0=S(bottom), 1=W(left), 2=N(top), 3=E(right).
   * This is the standard layout when South is the viewer.
   */
  static SEAT_POSITIONS = ['S', 'W', 'N', 'E'];

  constructor() {
    this._onActiveChange = null;
    this._onNewBoard = null;
    this._onBoardChange = null;
    this._observers = [];
    this._boardObserver = null;
    this._nameBars = [];
    this._seatPositions = [...BBOObserver.SEAT_POSITIONS];
    this._hasTable = false;
    this._boardLabel = null;
  }

  /**
   * @param {(seat: string|null) => void} fn — called when active player changes
   */
  onActiveChange(fn) {
    this._onActiveChange = fn;
  }

  /**
   * @param {() => void} fn — called when a new board starts
   */
  onNewBoard(fn) {
    this._onNewBoard = fn;
  }

  /**
   * @param {(boardLabel: string|null) => void} fn — called when board/table signature changes
   */
  onBoardChange(fn) {
    this._onBoardChange = fn;
  }

  /**
   * Override the default DOM-index-to-seat mapping when page state is available.
   * @param {string[]} seats
   */
  setSeatPositions(seats) {
    if (!Array.isArray(seats) || seats.length < 4) return;

    const next = seats.slice(0, 4).map((seat, index) => {
      return typeof seat === 'string' && seat ? seat : BBOObserver.SEAT_POSITIONS[index];
    });

    this._seatPositions = next;
  }

  /**
   * Find .nameBarClass elements and start observing.
   * @returns {boolean} true if name bars were found
   */
  start() {
    if (!this._syncNameBars()) return false;

    // Observe body for deal-end-panel and table mount/unmount changes.
    this._startBoardObserver();

    return true;
  }

  /**
   * Disconnect all observers.
   */
  stop() {
    for (const obs of this._observers) {
      obs.disconnect();
    }
    this._observers = [];
    if (this._boardObserver) {
      this._boardObserver.disconnect();
      this._boardObserver = null;
    }
    this._nameBars = [];
    this._hasTable = false;
  }

  /** @private */
  _syncNameBars() {
    const boardLabel = this._getVisibleBoardLabel();
    const nextNameBars = Array.from(document.querySelectorAll('.nameBarClass'))
      .filter((bar) => this._isVisibleNameBar(bar))
      .slice(0, 4);
    if (nextNameBars.length < 4) {
      this._disconnectNameBarObservers();
      this._nameBars = [];
      this._hasTable = false;
      this._boardLabel = null;
      return false;
    }

    if (this._hasSameNameBars(nextNameBars)) {
      this._hasTable = true;
      this._boardLabel = boardLabel || this._boardLabel;
      return true;
    }

    this._disconnectNameBarObservers();
    this._nameBars = nextNameBars;
    this._hasTable = true;
    this._boardLabel = boardLabel;

    // Observe class/style changes on each name bar.
    this._nameBars.forEach((bar) => {
      const observer = new MutationObserver(() => {
        this._detectActive();
      });
      observer.observe(bar, {
        attributes: true,
        attributeFilter: ['class', 'style']
      });
      this._observers.push(observer);
    });

    this._detectActive();
    return true;
  }

  /** @private */
  _disconnectNameBarObservers() {
    for (const obs of this._observers) {
      obs.disconnect();
    }
    this._observers = [];
  }

  /** @private */
  _hasSameNameBars(nextNameBars) {
    return (
      this._nameBars.length === nextNameBars.length &&
      this._nameBars.every((bar, index) => bar === nextNameBars[index])
    );
  }

  /** @private */
  _isVisibleNameBar(bar) {
    if (!bar?.isConnected) return false;

    const style = getComputedStyle(bar);
    if (style.display === 'none' || style.visibility === 'hidden') {
      return false;
    }

    const rect = bar.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /** @private */
  _detectActive() {
    const styles = this._nameBars.slice(0, 4).map((bar) => this._getBarStyle(bar));
    let activeSeat = null;

    for (let i = 0; i < styles.length; i++) {
      if (this._matchesKnownActiveStyle(styles[i])) {
        activeSeat = this._seatPositions[i] || BBOObserver.SEAT_POSITIONS[i];
        break;
      }
    }

    if (!activeSeat) {
      const counts = new Map();
      for (const style of styles) {
        counts.set(style.signature, (counts.get(style.signature) || 0) + 1);
      }

      for (let i = 0; i < styles.length; i++) {
        const count = counts.get(styles[i].signature);
        // A bar under the mouse pointer only looks unique because of BBO's
        // hover styling — never treat it as the active player.
        if (count === 1 && counts.size > 1 && !this._isHovered(this._nameBars[i])) {
          activeSeat = this._seatPositions[i] || BBOObserver.SEAT_POSITIONS[i];
          break;
        }
      }
    }

    if (this._onActiveChange) {
      this._onActiveChange(activeSeat);
    }
  }

  /** @private */
  _getBarStyle(bar) {
    const computed = getComputedStyle(bar);
    const backgroundColor = bar.style.backgroundColor || computed.backgroundColor;
    const color = bar.style.color || computed.color;
    return {
      backgroundColor,
      color,
      signature: `${backgroundColor}|${color}`
    };
  }

  /** @private */
  _matchesKnownActiveStyle(style) {
    return BBOObserver.ACTIVE_COLORS.includes(style.backgroundColor);
  }

  /** @private */
  _isHovered(bar) {
    try {
      return !!bar && bar.matches(':hover');
    } catch {
      return false;
    }
  }

  /** @private */
  _getVisibleBoardLabel() {
    const candidates = Array.from(document.querySelectorAll(
      'vul-panel, .vulPanelInnerPanelClass, [class*="vulPanelInnerPanelClass"]'
    )).filter((element) => this._isVisibleNameBar(element));

    for (const candidate of candidates) {
      const inner = candidate.matches('.vulPanelInnerPanelClass, [class*="vulPanelInnerPanelClass"]')
        ? candidate
        : candidate.querySelector('.vulPanelInnerPanelClass, [class*="vulPanelInnerPanelClass"]');

      const text = inner?.textContent?.trim() || candidate.textContent?.trim() || '';
      const match = text.match(/\b(\d{1,3})\b/);
      if (match) {
        return match[1];
      }
    }

    return null;
  }

  /** @private */
  _getTableSignature() {
    if (!this._hasTable || !this._boardLabel || this._nameBars.length < 4) {
      return null;
    }

    const names = this._nameBars
      .slice(0, 4)
      .map((bar) => bar.textContent.replace(/\s+/g, ' ').trim())
      .join('|');

    return `${this._boardLabel}|${names}`;
  }

  /** @private */
  _startBoardObserver() {
    let dealEndVisible = !!document.querySelector('.deal-end-panel');
    let hadTable = this._hasTable;
    let lastSignature = this._getTableSignature();

    this._boardObserver = new MutationObserver(() => {
      const hasTable = this._syncNameBars();
      const nowVisible = !!document.querySelector('.deal-end-panel');
      const nextSignature = this._getTableSignature();

      // New board: panel was visible and disappeared while we stayed at a table.
      if (hadTable && hasTable && dealEndVisible && !nowVisible) {
        if (this._onNewBoard) this._onNewBoard();
      }

      if (nextSignature && lastSignature && nextSignature !== lastSignature) {
        if (this._onBoardChange) {
          this._onBoardChange(this._boardLabel);
        }
      }

      if (hadTable && !hasTable && this._onActiveChange) {
        this._onActiveChange(null);
      }

      dealEndVisible = nowVisible;
      hadTable = hasTable;
      if (nextSignature) {
        lastSignature = nextSignature;
      }
    });

    this._boardObserver.observe(document.body, {
      attributes: true,
      childList: true,
      characterData: true,
      subtree: true
    });
  }
}
