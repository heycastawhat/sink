// iPad and wider: the app fills the screen and scrolls inside, never the page. A keyboard (or a hardware keyboard's
// shortcut bar) shrinks what's visible but not the page, so Safari scrolls the whole app up to show the caret: you
// could drag the app out of its window, and iPadOS blurred the top bar sliding under the status bar. Instead the app
// is sized to what's visible (--app-h) and the page kept at the top. Phones scroll the page itself, so not there.
const wide = matchMedia('(min-width: 744px)');
const vv = window.visualViewport;
// Pinch-zoomed in, the visible area is meant to be smaller than the page; leave it alone.
const zoomed = () => vv.scale > 1.01;

function fitHeight() {
  document.documentElement.style.setProperty('--app-h', wide.matches && !zoomed() ? `${Math.round(vv.height)}px` : '');
}

// Only once the page is still: put back on every scroll event, it fought the scroll in progress and the app shook.
let settling;
function backToTop() {
  clearTimeout(settling);
  settling = setTimeout(() => {
    if (wide.matches && !zoomed() && (scrollY || scrollX)) scrollTo(0, 0);
  }, 120);
}

// With a keyboard up Safari lets the page be panned however it's styled (overflow: hidden is ignored, WebKit bug
// 240860), and a trackpad pans it even over a note that could scroll. Those scrolls are handled here instead.
const pannable = () => wide.matches && !zoomed() && document.documentElement.clientHeight - vv.height > 20;

/** The nearest thing under the event that can still scroll by `dy` (up if negative). */
function scrollerFor(e, dy) {
  for (const el of e.composedPath()) {
    if (!(el instanceof Element) || el === document.body || el === document.documentElement) continue;
    const room = dy < 0 ? el.scrollTop : el.scrollHeight - el.clientHeight - el.scrollTop;
    if (room >= 1 && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
  }
  return null;
}

// Safari sends no wheel events for the glide after the fingers lift, so a scroll taken over here needs its own.
let glide = 0;
let glideTimer;
let recent = [];
const stopGlide = () => {
  cancelAnimationFrame(glide);
  clearTimeout(glideTimer);
};
function startGlide(el) {
  const span = recent.at(-1).at - recent[0].at;
  // A few events close together is a trackpad; a mouse wheel's single notch shouldn't coast.
  if (recent.length < 4 || span <= 0) return;
  let speed = recent.slice(1).reduce((sum, r) => sum + r.dy, 0) / span;
  let last = performance.now();
  let top = el.scrollTop;
  const step = (now) => {
    const dt = Math.max(0, now - last);
    last = now;
    speed *= 0.998 ** dt;
    // Kept here rather than read back: scrollTop is rounded, which would stall the slow end.
    top += speed * dt;
    el.scrollTop = top;
    if (Math.abs(speed) > 0.02 && Math.abs(el.scrollTop - top) < 2) glide = requestAnimationFrame(step);
  };
  glide = requestAnimationFrame(step);
}

function onWheel(e) {
  stopGlide();
  // Handled already (a board pans itself), a pinch, or sideways (a wide table).
  if (e.defaultPrevented || e.ctrlKey || !pannable() || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
  e.preventDefault();
  const el = scrollerFor(e, e.deltaY);
  if (!el) return;
  const dy = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1);
  el.scrollTop += dy;
  const at = performance.now();
  recent = [...recent.filter((r) => at - r.at < 80 && r.dy * dy > 0), { at, dy }];
  glideTimer = setTimeout(startGlide, 40, el);
}

// A finger scrolls the pane under it natively; only a drag with nothing left to scroll would move the page.
let touch = null;
function onTouchStart(e) {
  stopGlide();
  touch = e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY, ours: null } : null;
}
function onTouchMove(e) {
  if (!touch || e.touches.length !== 1 || e.defaultPrevented || !e.cancelable || !pannable()) return;
  if (touch.ours === null) {
    const dx = touch.x - e.touches[0].clientX;
    const dy = touch.y - e.touches[0].clientY;
    if (!dx && !dy) return;
    // Decided once, on the first move: Safari settles then what the whole drag scrolls.
    touch.ours = Math.abs(dy) >= Math.abs(dx) && !e.target.closest?.('input[type="range"]') && !scrollerFor(e, dy);
  }
  if (touch.ours) e.preventDefault();
}

export function initViewport() {
  if (!vv) return;
  const fit = () => {
    fitHeight();
    backToTop();
  };
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
  addEventListener('scroll', backToTop, { passive: true });
  wide.addEventListener('change', fit);
  addEventListener('wheel', onWheel, { passive: false });
  addEventListener('touchstart', onTouchStart, { passive: true });
  addEventListener('touchmove', onTouchMove, { passive: false });
  addEventListener('pointerdown', stopGlide, { passive: true, capture: true });
  addEventListener('keydown', stopGlide, true);
  fit();
}
