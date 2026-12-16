import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {
  THEME_KEY,
  bootTheme,
  chooseTheme,
  parseTheme,
  themeScript,
  themeStore,
  type ThemeChoice,
} from "../../src/lib/client/theme";

/*
 * The theme's boot script exactly as the root layout inlines it (`themeScript`,
 * not a copy), run once per page in a fresh `node:vm` context whose only
 * globals are a stub `window` (localStorage, matchMedia, getComputedStyle,
 * requestAnimationFrame and its events) and `document`: a reference to module
 * scope would throw here. tsx compiles with esbuild's keepNames, which wraps
 * the script's inner functions in a `__name` helper that Next's compiler does
 * not add, so the context also has an identity `__name`.
 *
 * Every row of the I/O matrix (story-theme-switch-plan.md) that the script
 * owns: never chosen, chosen at boot, junk, pick, the same pick, another tab,
 * storage refused; that a switch never starts a transition; and that the
 * bundle's own call (`ThemeBoot`) does nothing where the script has run.
 */

const CALM = "*,*::before,*::after{transition:none!important}";

class Sheet {
  textContent = "";
  list: Sheet[] | null = null;
  remove() {
    this.list?.splice(this.list.indexOf(this), 1);
    this.list = null;
  }
}

type Entry = { kind: "write" | "flush"; calm: boolean };

function page({
  store = new Map<string, string>(),
  dark = false,
  refuse = false,
}: {
  store?: Map<string, string>;
  dark?: boolean;
  // `true`: every call throws; "access": reading `window.localStorage` does.
  refuse?: boolean | "access";
} = {}) {
  const sheets: Sheet[] = [];
  const frames: (() => void)[] = [];
  // Every write to <html> and every forced style read, with whether a sheet
  // turning transitions off was in <head> at that moment.
  const log: Entry[] = [];
  const calm = () => sheets.some((sheet) => sheet.textContent === CALM);
  const classes = new Set<string>();
  const attributes = new Map<string, string>();
  const root = {
    classList: {
      toggle(name: string, force: boolean) {
        log.push({ kind: "write", calm: calm() });
        if (force) classes.add(name);
        else classes.delete(name);
        return force;
      },
    },
    setAttribute(name: string, value: string) {
      log.push({ kind: "write", calm: calm() });
      attributes.set(name, value);
    },
    removeAttribute(name: string) {
      log.push({ kind: "write", calm: calm() });
      attributes.delete(name);
    },
    getAttribute: (name: string) => attributes.get(name) ?? null,
  };
  const deny = (): never => {
    throw new Error("SecurityError: the browser refused site storage");
  };
  const storage = {
    getItem: (key: string) => (refuse ? deny() : (store.get(key) ?? null)),
    setItem: (key: string, value: string) =>
      refuse ? deny() : void store.set(key, String(value)),
    removeItem: (key: string) => (refuse ? deny() : void store.delete(key)),
  };
  const media = Object.assign(new EventTarget(), { matches: dark });
  const window = Object.assign(new EventTarget(), {
    matchMedia(query: string) {
      assert.equal(query, "(prefers-color-scheme: dark)");
      return media;
    },
    getComputedStyle(element: unknown) {
      assert.equal(element, root);
      return {
        getPropertyValue() {
          log.push({ kind: "flush", calm: calm() });
          return "";
        },
      };
    },
    requestAnimationFrame(callback: () => void) {
      frames.push(callback);
      return frames.length;
    },
  });
  Object.defineProperty(window, "localStorage", {
    get: () => (refuse === "access" ? deny() : storage),
  });
  const document = {
    documentElement: root,
    head: {
      appendChild(sheet: Sheet) {
        sheets.push(sheet);
        sheet.list = sheets;
        return sheet;
      },
    },
    createElement(tag: string) {
      assert.equal(tag, "style");
      return new Sheet();
    },
  };
  vm.runInContext(
    themeScript,
    vm.createContext({ window, document, __name: (fn: unknown) => fn }),
  );
  return {
    document,
    store,
    log,
    sheets,
    frames,
    state: () => ({
      dark: classes.has("dark"),
      theme: attributes.get("data-theme") ?? null,
    }),
    /** Runs the frame callbacks the script asked for. */
    frame: () => frames.splice(0).forEach((callback) => callback()),
    /** The device switches to dark or light. */
    device(next: boolean) {
      media.matches = next;
      media.dispatchEvent(new Event("change"));
    },
    /** Another tab wrote or removed `key` (`null`: it cleared the storage). */
    otherTab(key: string | null) {
      window.dispatchEvent(Object.assign(new Event("storage"), { key }));
    },
    /** This tab's control, through the module's own `chooseTheme`. */
    choose(next: ThemeChoice) {
      Reflect.set(globalThis, "window", window);
      try {
        chooseTheme(next);
      } finally {
        Reflect.deleteProperty(globalThis, "window");
      }
    },
    /** React drew the whole page itself: <html> lost its attributes. */
    redraw() {
      classes.clear();
      attributes.clear();
    },
    /** `ThemeBoot`: the module's own `bootTheme`, called in this document. */
    boot() {
      Reflect.set(globalThis, "window", window);
      Reflect.set(globalThis, "document", document);
      try {
        bootTheme(THEME_KEY);
      } finally {
        Reflect.deleteProperty(globalThis, "window");
        Reflect.deleteProperty(globalThis, "document");
      }
    },
  };
}
type Page = ReturnType<typeof page>;

const stored = (choice: string) => new Map([[THEME_KEY, choice]]);

/*
 * `change` re-applies the theme the quiet way: every write lands while the
 * sheet is in <head>, a forced style read follows the writes under it, and
 * the sheet stays until the next frame and goes then.
 */
function quietly(tab: Page, change: () => void) {
  const from = tab.log.length;
  change();
  const entries = tab.log.slice(from);
  assert.ok(entries.length >= 2, "the change wrote and flushed");
  assert.ok(
    entries.every((entry) => entry.calm),
    "every write and the flush ran with transitions off",
  );
  assert.equal(entries.at(-1)?.kind, "flush");
  assert.equal(tab.sheets.length, 1, "the sheet waits for the next frame");
  tab.frame();
  assert.equal(tab.sheets.length, 0, "the sheet is gone after the frame");
}

test("parseTheme reads light and dark, and anything else as System", () => {
  assert.equal(parseTheme("light"), "light");
  assert.equal(parseTheme("dark"), "dark");
  for (const value of [
    "system",
    "blue",
    "",
    "Dark",
    " dark",
    null,
    undefined,
    1,
  ])
    assert.equal(parseTheme(value), "system");
});

test("the script is the boot function called with the key", () => {
  assert.match(themeScript, /^\(function /);
  assert.ok(themeScript.endsWith(`)(${JSON.stringify(THEME_KEY)})`));
  assert.equal(THEME_KEY, "ledger:theme");
});

test("never chosen: follows the device live, with no data-theme", () => {
  const tab = page();
  assert.deepEqual(tab.state(), { dark: false, theme: null });
  // The boot apply draws nothing yet, so it needs no sheet.
  assert.ok(tab.log.every((entry) => entry.kind === "write" && !entry.calm));
  assert.equal(tab.frames.length, 0);
  quietly(tab, () => tab.device(true));
  assert.deepEqual(tab.state(), { dark: true, theme: null });
  quietly(tab, () => tab.device(false));
  assert.deepEqual(tab.state(), { dark: false, theme: null });
  assert.equal(tab.store.size, 0, "nothing was stored");

  assert.deepEqual(page({ dark: true }).state(), { dark: true, theme: null });
});

test("chosen at boot: applied at once, and the device is ignored", () => {
  const dark = page({ store: stored("dark") });
  assert.deepEqual(dark.state(), { dark: true, theme: "dark" });
  assert.equal(dark.frames.length, 0);
  const writes = dark.log.length;
  dark.device(true);
  dark.device(false);
  assert.deepEqual(dark.state(), { dark: true, theme: "dark" });
  assert.equal(dark.log.length, writes, "a device change wrote nothing");

  const light = page({ store: stored("light"), dark: true });
  assert.deepEqual(light.state(), { dark: false, theme: "light" });
  light.device(false);
  light.device(true);
  assert.deepEqual(light.state(), { dark: false, theme: "light" });
});

test("a second run in the same document only applies the choice again", () => {
  const tab = page({ store: stored("dark") });
  tab.redraw();
  tab.boot();
  assert.deepEqual(tab.state(), { dark: true, theme: "dark" });
  // Still one set of listeners: one sheet, and one write each, per switch.
  const entries = tab.log.length;
  quietly(tab, () => tab.choose("light"));
  assert.deepEqual(tab.state(), { dark: false, theme: "light" });
  assert.equal(
    tab.log.slice(entries).filter((entry) => entry.kind === "write").length,
    2,
  );
  // It applies the choice made since, not the one the page opened with.
  tab.redraw();
  tab.boot();
  assert.deepEqual(tab.state(), { dark: false, theme: "light" });
});

test("a junk value is read as System", () => {
  for (const junk of ["blue", "", "Dark", "system", " dark"]) {
    const tab = page({ store: stored(junk), dark: true });
    assert.deepEqual(tab.state(), { dark: true, theme: null }, junk);
    quietly(tab, () => tab.device(false));
    assert.deepEqual(tab.state(), { dark: false, theme: null }, junk);
  }
});

test("a pick applies at once with no transition and is remembered", () => {
  const store = new Map<string, string>();
  const tab = page({ store });
  quietly(tab, () => tab.choose("dark"));
  assert.deepEqual(tab.state(), { dark: true, theme: "dark" });
  assert.deepEqual([...store], [[THEME_KEY, "dark"]]);

  quietly(tab, () => tab.choose("light"));
  assert.deepEqual(tab.state(), { dark: false, theme: "light" });
  assert.deepEqual([...store], [[THEME_KEY, "light"]]);

  // System removes the key and follows the device again.
  quietly(tab, () => tab.choose("system"));
  assert.deepEqual(tab.state(), { dark: false, theme: null });
  assert.equal(store.size, 0);
  quietly(tab, () => tab.device(true));
  assert.deepEqual(tab.state(), { dark: true, theme: null });

  // A reload opens on what was chosen: here, System on a dark device.
  quietly(tab, () => tab.choose("light"));
  assert.deepEqual(page({ store, dark: true }).state(), {
    dark: false,
    theme: "light",
  });
});

test("the same pick changes nothing, and an unknown one is System", () => {
  const store = stored("dark");
  const tab = page({ store });
  tab.choose("dark");
  tab.frame();
  assert.deepEqual(tab.state(), { dark: true, theme: "dark" });
  assert.deepEqual([...store], [[THEME_KEY, "dark"]]);

  tab.choose("blue" as ThemeChoice);
  tab.frame();
  assert.deepEqual(tab.state(), { dark: false, theme: null });
  assert.equal(store.size, 0);
});

test("another tab's write, removal or clear() is followed", () => {
  const store = new Map<string, string>();
  const other = page({ store });
  const tab = page({ store });

  other.choose("dark");
  quietly(tab, () => tab.otherTab(THEME_KEY));
  assert.deepEqual(tab.state(), { dark: true, theme: "dark" });

  other.choose("light");
  quietly(tab, () => tab.otherTab(THEME_KEY));
  assert.deepEqual(tab.state(), { dark: false, theme: "light" });

  // Removed: System, which follows the device again.
  other.choose("system");
  quietly(tab, () => tab.otherTab(THEME_KEY));
  assert.deepEqual(tab.state(), { dark: false, theme: null });
  quietly(tab, () => tab.device(true));
  assert.deepEqual(tab.state(), { dark: true, theme: null });

  other.choose("light");
  tab.otherTab(THEME_KEY);
  tab.frame();
  assert.deepEqual(tab.state(), { dark: false, theme: "light" });
  // clear() reports no key at all.
  store.clear();
  quietly(tab, () => tab.otherTab(null));
  assert.deepEqual(tab.state(), { dark: true, theme: null });

  // Another key is not this one: nothing is read or written.
  store.set(THEME_KEY, "light");
  const entries = tab.log.length;
  tab.otherTab("ledger:sidebar");
  assert.equal(tab.log.length, entries);
  assert.deepEqual(tab.state(), { dark: true, theme: null });
});

test("storage refused: never throws, and the tab still switches", () => {
  for (const refuse of [true, "access"] as const) {
    const store = new Map<string, string>();
    // Opens on System, on the dark device, without throwing.
    const tab = page({ store, dark: true, refuse });
    assert.deepEqual(tab.state(), { dark: true, theme: null }, String(refuse));

    quietly(tab, () => tab.choose("light"));
    assert.deepEqual(tab.state(), { dark: false, theme: "light" });
    assert.equal(store.size, 0, "nothing could be stored");
    tab.device(false);
    tab.device(true);
    assert.deepEqual(tab.state(), { dark: false, theme: "light" });
    // A storage event it cannot read keeps the tab's own choice.
    tab.otherTab(THEME_KEY);
    tab.frame();
    assert.deepEqual(tab.state(), { dark: false, theme: "light" });

    // The next page knows nothing of it: System, dark again.
    assert.deepEqual(page({ store, dark: true, refuse }).state(), {
      dark: true,
      theme: null,
    });
  }
});

test("themeStore reads html[data-theme], and the server says System", () => {
  const store = new Map<string, string>();
  const tab = page({ store });
  Reflect.set(globalThis, "document", tab.document);
  try {
    assert.equal(themeStore.get(), "system");
    for (const choice of ["dark", "light", "system"] as const) {
      tab.choose(choice);
      assert.equal(themeStore.get(), choice);
    }
  } finally {
    Reflect.deleteProperty(globalThis, "document");
  }
  assert.equal(themeStore.getServer(), "system");
});
