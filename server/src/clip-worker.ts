import { ClipError, extractArticle, fragmentMarkdown } from "./clip";
import type { Reading } from "./clip";

declare const self: Worker;

// Reads pages, one at a time, for readPage in clip.ts, which ends this worker if one takes too long.
self.onmessage = ({ data }: MessageEvent<{ html: string; url: string; selection: boolean }>) => {
  let reading: Reading;
  try {
    reading = data.selection ? { title: "", markdown: fragmentMarkdown(data.html, data.url) } : extractArticle(data.html, data.url);
  } catch (err) {
    if (!(err instanceof ClipError)) throw err;
    // An error loses its class on the way out.
    reading = { status: err.status, message: err.message };
  }
  self.postMessage(reading);
};
