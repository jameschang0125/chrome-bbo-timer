(() => {
  'use strict';

  if (window.__bboTimerBridgeLoaderRan) return;
  window.__bboTimerBridgeLoaderRan = true;

  const script = document.createElement('script');
  script.src = chrome.runtime.getURL('src/content/page-state-bridge.js');
  script.onload = () => script.remove();
  (document.head || document.documentElement).appendChild(script);
})();
