// Errata (https://github.com/ingoau/errata): developer notes about Sink itself, written in the app and sent to the
// Errata server whose connection code you paste in. Off until switched on in Settings → Developer, in this browser
// only; none of it is loaded before then.

let loading;

function load() {
  loading ??= import('errata-sdk').then(
    (sdk) => {
      // Set by vite.config.js; missing when the build didn't know it.
      sdk.configure({ commit: document.querySelector('meta[name="sink-commit"]')?.content });
      return sdk;
    },
    (err) => {
      // Offline, or the server was updated: the next try starts over.
      loading = undefined;
      throw err;
    },
  );
  return loading;
}

export function isErrataOn() {
  try {
    return localStorage.getItem('errata.enabled') === '1';
  } catch {
    return false; // private mode etc.
  }
}

export const setErrataOn = async (on) => (await load()).setEnabled(on);

/** Opens the form. Does nothing while Errata is off. */
export async function writeNote() {
  if (!isErrataOn()) return;
  const route = location.hash || '#/';
  // The address names the note or folder that's open (or holds shared text), and everyone in the Errata project sees
  // `screen`. So that only says which view it was; the whole address is a file the sender can remove, private unless shared.
  const screen = route.match(/^#\/[a-z]*/)?.[0] ?? '#/';
  const info = { route, layout: document.getElementById('app').dataset.layout };
  const attachments = [new File([JSON.stringify(info, null, 2)], 'route.json', { type: 'application/json' })];
  (await load()).open({ screen, attachments });
}

/** Sets up the shortcut, and carries on sending notes left from last time. `onError` hears why the form didn't open. */
export function startErrata(onError) {
  if (isErrataOn()) load().catch(() => {});
  addEventListener('keydown', (e) => {
    // Alt+Shift+F by the key's place: on a Mac, Option changes the letter it types. Left alone while Errata is off.
    if (!e.altKey || !e.shiftKey || e.ctrlKey || e.metaKey || e.code !== 'KeyF' || !isErrataOn()) return;
    e.preventDefault();
    writeNote().catch(onError);
  });
}
