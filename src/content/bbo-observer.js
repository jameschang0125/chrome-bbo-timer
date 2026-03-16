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
    this._observers = [];
    this._boardObserver = null;
    this._nameBars = [];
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
   * Find .nameBarClass elements and start observing.
   * @returns {boolean} true if name bars were found
   */
  start() {
    this._nameBars = Array.from(document.querySelectorAll('.nameBarClass'));
    if (this._nameBars.length < 4) return false;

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

    // Do an initial detection
    this._detectActive();

    // Observe body for deal-end-panel (new board indicator)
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
  }

  /** @private */
  _detectActive() {
    const styles = this._nameBars.slice(0, 4).map((bar) => this._getBarStyle(bar));
    let activeSeat = null;

    for (let i = 0; i < styles.length; i++) {
      if (this._matchesKnownActiveStyle(styles[i])) {
        activeSeat = BBOObserver.SEAT_POSITIONS[i];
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
        if (count === 1 && counts.size > 1) {
          activeSeat = BBOObserver.SEAT_POSITIONS[i];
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
  _startBoardObserver() {
    let dealEndVisible = !!document.querySelector('.deal-end-panel');

    this._boardObserver = new MutationObserver(() => {
      const nowVisible = !!document.querySelector('.deal-end-panel');
      // New board: panel was visible (end of previous board) and just disappeared
      if (dealEndVisible && !nowVisible) {
        if (this._onNewBoard) this._onNewBoard();
      }
      dealEndVisible = nowVisible;
    });

    this._boardObserver.observe(document.body, {
      childList: true,
      subtree: true
    });
  }
}
