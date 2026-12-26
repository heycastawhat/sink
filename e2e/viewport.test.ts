import { expect } from "bun:test";
import { eventually, suite } from "./harness";

const s = suite();

/** Opens a long note as an iPad with a hardware keyboard sees it: its shortcut bar covers the bottom `bar` pixels. */
async function openWithBar(bar: number) {
  await s.sink.api("/prefs", { method: "PATCH", json: { layout: "tabs", layoutChosen: true } });
  await s.sink.api("/notes/file?path=Long.md", { method: "PUT", json: { content: "Paragraph\n\n".repeat(250), base_hash: null } }).catch(() => {});
  const p = await s.browser.page(await s.browser.profile());
  await p.addInitScript((bar) => {
    const real = Object.getOwnPropertyDescriptor(VisualViewport.prototype, "height")!.get!;
    Object.defineProperty(VisualViewport.prototype, "height", { get() { return real.call(this) - bar; } });
    const w = window as any;
    w.prevented = [];
    // Added before the app's own listener, so look once every listener has run.
    addEventListener("wheel", (e) => setTimeout(() => w.prevented.push(e.defaultPrevented)), { passive: true });
  }, bar);
  await p.goto(`${s.sink.url}/#/n/Long.md`);
  await p.locator("#note-status", { hasText: /Edited|Saved/ }).waitFor();
  const scroll = p.locator("#note-screen .note-scroll");
  const top = () => scroll.evaluate((el) => el.scrollTop);
  const prevented = () => p.evaluate(() => (window as any).prevented.splice(0) as boolean[]);
  return { p, scroll, top, prevented };
}

s.it("with a keyboard bar up, scrolling moves the note and never reaches the page", async () => {
  const { p, scroll, top, prevented } = await openWithBar(69);
  expect(await p.locator("#app").evaluate((el) => el.getBoundingClientRect().height)).toBe(900 - 69);

  await scroll.hover();
  await p.mouse.wheel(0, 300);
  await eventually(async () => expect(await top()).toBe(300));
  // One notch of a mouse wheel doesn't coast.
  await p.waitForTimeout(200);
  expect(await top()).toBe(300);

  // At either end there's nothing left to scroll, and that's when Safari would take the page instead.
  await scroll.evaluate((el) => (el.scrollTop = 0));
  await p.mouse.wheel(0, -200);
  // Over the bar at the top, too, where nothing scrolls.
  await p.locator("#note-screen .note-bar").hover();
  await p.mouse.wheel(0, 200);
  await p.waitForTimeout(100);
  expect(await top()).toBe(0);
  expect(await prevented()).toEqual([true, true, true]);
});

s.it("a trackpad flick coasts to a stop, and a touch stops it", async () => {
  const { p, scroll, top } = await openWithBar(69);
  const flick = () =>
    scroll.evaluate(async (el) => {
      for (let i = 0; i < 8; i++) {
        el.dispatchEvent(new WheelEvent("wheel", { deltaY: 20, bubbles: true, cancelable: true, composed: true }));
        await new Promise((r) => setTimeout(r, 12));
      }
      return el.scrollTop;
    });
  const lifted = await flick();
  await eventually(async () => expect(await top()).toBeGreaterThan(lifted + 100));

  await flick();
  await p.waitForTimeout(150);
  await scroll.dispatchEvent("pointerdown");
  const stopped = await top();
  await p.waitForTimeout(200);
  expect(await top()).toBe(stopped);
});

s.it("without a keyboard, scrolling is left to the browser", async () => {
  const { p, scroll, top, prevented } = await openWithBar(0);
  await scroll.hover();
  await p.mouse.wheel(0, 300);
  await eventually(async () => expect(await top()).toBe(300));
  expect(await prevented()).toEqual([false]);
});
