import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {
  THEME_KEY,
  bootTheme,
  chooseTheme,
  nextTheme,
  parseTheme,
  themeScript,
  themeStore,
  type ThemeChoice,
} from "../../src/lib/client/theme";

/*
 * The theme's boot script exactly as the root layout inlines it (`themeScript`,
 * not a copy), run once per page in a fresh `node:vm` context whose only
 * globals are a stub `window` (localStorage, matchMedia, getComputedStyle and
 * its events), `document` (<html> and the stylesheets) and `CSS`: a reference
 * to module scope would throw here. tsx compiles with esbuild's keepNames,
 * which wraps the script's inner functions in a `__name` helper that Next's
 * compiler does not add, so the context also has an identity `__name`.
 *
 * Every row of the I/O matrix (story-theme-switch-plan.md) that the script
 * owns: never chosen, chosen at boot, junk, pick, the same pick, another tab,
 * storage refused; that every switch fades the colour tokens from what is on
 * screen to the new look, in no time where nobody would see it; and that the
 * bundle's own call (`ThemeBoot`) does nothing where the script has run.
 */

// What the stylesheet declares. The last one is not a colour.
const LIGHT: Record<string, string> = {
  "--background": "#f5f4f0",
  "--foreground": "#1c1c1a",
  "--hover-wash": "rgba(0, 0, 0, 0.04)",
};
const DARK: Record<string, string> = {
  "--background": "#1a1917",
  "--foreground": "#f2f1ec",
  "--hover-wash": "rgba(255, 255, 255, 0.07)",
};
const FADE = { duration: 240, easing: "ease-in-out" };

type Look = Record<string, string>;

/** What `Element.animate` hands back, as far as the script uses it. */
class Fade {
  running = true;
  onfinish: (() => void) | null = null;
  constructor(
    readonly frames: Look[],
    readonly options: { duration: number; easing: string },
  ) {}
  cancel() {
    this.running = false;
  }
  /** It ran to its end: it lets go of the colours, then it tells. */
  finish() {
    this.running = false;
    this.onfinish?.();
  }
}

// `fading`: html[data-theme-fade], null when the other transitions are on.
type Entry = { kind: "write" | "read"; fading: string | null };

function page({
  store = new Map<string, string>(),
  dark = false,
  refuse = false,
  still = false,
  hidden = false,
  registers = true,
}: {
  store?: Map<string, string>;
  dark?: boolean;
  // `true`: every call throws; "access": reading `window.localStorage` does.
  refuse?: boolean | "access";
  // Reduced motion; a tab in the background; `false`: an older browser.
  still?: boolean;
  hidden?: boolean;
  registers?: boolean;
} = {}) {
  const fades: Fade[] = [];
  const registered: { name: string }[] = [];
  // Every write of the look to <html> and every read of a computed style, with
  // what `data-theme-fade` was at that moment.
  const log: Entry[] = [];
  const classes = new Set<string>();
  const attributes = new Map<string, string>();
  const fading = () => attributes.get("data-theme-fade") ?? null;
  const write = (name: string) => {
    if (name !== "data-theme-fade")
      log.push({ kind: "write", fading: fading() });
  };
  // A token on <html> as it is on screen: its declared value, or a running
  // fade's value halfway.
  const value = (name: string) => {
    const fade = fades.findLast(({ running }) => running);
    if (fade && name in fade.frames[0])
      return `halfway(${fade.frames[0][name]}, ${fade.frames[1][name]})`;
    return (classes.has("dark") ? DARK : LIGHT)[name] ?? "";
  };
  const root = {
    classList: {
      toggle(name: string, force: boolean) {
        write(name);
        if (force) classes.add(name);
        else classes.delete(name);
        return force;
      },
    },
    setAttribute(name: string, text: string) {
      write(name);
      attributes.set(name, text);
    },
    removeAttribute(name: string) {
      write(name);
      attributes.delete(name);
    },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    animate(frames: Look[], options: Fade["options"]) {
      // Copied: the script's objects are another realm's.
      const fade = new Fade(
        Array.from(frames, (frame) => ({ ...frame })),
        { ...options },
      );
      fades.push(fade);
      return fade;
    },
  };
  const deny = (): never => {
    throw new Error("SecurityError: the browser refused it");
  };
  const storage = {
    getItem: (key: string) => (refuse ? deny() : (store.get(key) ?? null)),
    setItem: (key: string, text: string) =>
      refuse ? deny() : void store.set(key, String(text)),
    removeItem: (key: string) => (refuse ? deny() : void store.delete(key)),
  };
  const media = Object.assign(new EventTarget(), { matches: dark });
  const window = Object.assign(new EventTarget(), {
    matchMedia(query: string) {
      if (query === "(prefers-reduced-motion: reduce)")
        return { matches: still };
      assert.equal(query, "(prefers-color-scheme: dark)");
      return media;
    },
    getComputedStyle(element: unknown) {
      assert.equal(element, root);
      return {
        getPropertyValue(name: string) {
          log.push({ kind: "read", fading: fading() });
          return value(name);
        },
      };
    },
  });
  Object.defineProperty(window, "localStorage", {
    get: () => (refuse === "access" ? deny() : storage),
  });
  // A rule's declarations, as a browser lists them: the names, then the values.
  const declarations = (look: Look) =>
    Object.assign(Object.keys(look), {
      getPropertyValue: (name: string) => look[name],
    });
  const document = {
    documentElement: root,
    visibilityState: hidden ? "hidden" : "visible",
    styleSheets: [
      // An extension's sheet from another origin.
      Object.defineProperty({}, "cssRules", { get: deny }),
      {
        cssRules: [
          { media: "(width >= 48rem)" },
          { selectorText: ":root", style: declarations(LIGHT) },
          {
            selectorText: ".dark",
            style: declarations({
              "color-scheme": "dark",
              ...DARK,
              "--radius": "6px",
            }),
          },
        ],
      },
    ],
  };
  const CSS = {
    supports(property: string, text: string) {
      assert.equal(property, "color");
      return /^(#|rgba?\()/.test(text);
    },
    ...(registers
      ? {
          registerProperty(definition: { name: string }) {
            assert.ok(
              !registered.some(({ name }) => name === definition.name),
              "a name can be registered once",
            );
            registered.push({ ...definition });
          },
        }
      : {}),
  };
  vm.runInContext(
    themeScript,
    vm.createContext({ window, document, CSS, __name: (fn: unknown) => fn }),
  );
  return {
    document,
    store,
    log,
    fades,
    registered,
    fading,
    state: () => ({
      dark: classes.has("dark"),
      theme: attributes.get("data-theme") ?? null,
    }),
    /** Every colour token as it is on screen. */
    look: () =>
      Object.fromEntries(Object.keys(DARK).map((name) => [name, value(name)])),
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
 * `change` starts one fade, from the colours on screen to those of the new
 * look. The look is written, and the styles that follow from it computed, with
 * every other transition off; they come back when the fade has ended, after the
 * last colours have been computed too. Returns the fade, still running.
 */
function starts(tab: Page, change: () => void, options = FADE) {
  const from = tab.look();
  const entries = tab.log.length;
  const before = tab.fades.length;
  change();
  assert.equal(tab.fades.length, before + 1, "one fade");
  const fade = tab.fades[before];
  assert.deepEqual(fade.options, options);
  const last = tab.log.slice(entries);
  const writes = last.filter(({ kind }) => kind === "write");
  assert.equal(writes.length, 2, "the class and data-theme, once each");
  // Off are the other transitions, and the control's own too when it takes no
  // time.
  const off = options.duration > 0 ? "" : "none";
  assert.ok(
    writes.every(({ fading }) => fading === off),
    "written with the transitions off",
  );
  assert.deepEqual(last.at(-1), { kind: "read", fading: off });
  assert.equal(tab.fading(), off);
  assert.ok(
    tab.fades.every((other) => other === fade || !other.running),
    "the only one running",
  );
  assert.deepEqual(fade.frames, [from, tab.state().dark ? DARK : LIGHT]);
  return fade;
}
function fades(tab: Page, change: () => void, options = FADE) {
  const fade = starts(tab, change, options);
  const entries = tab.log.length;
  const off = tab.fading();
  fade.finish();
  assert.ok(tab.log.length > entries, "the last colours are computed");
  assert.deepEqual(tab.log.at(-1), { kind: "read", fading: off });
  assert.equal(tab.fading(), null, "the transitions are back");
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

test("one button: from System the look the device does not have comes first", () => {
  const round = (deviceDark: boolean) => {
    const seen: ThemeChoice[] = ["system"];
    for (let click = 0; click < 3; click++)
      seen.push(nextTheme(seen[click], deviceDark));
    return seen;
  };
  assert.deepEqual(round(false), ["system", "dark", "light", "system"]);
  assert.deepEqual(round(true), ["system", "light", "dark", "system"]);
});

test("the script is the boot function called with the key", () => {
  assert.match(themeScript, /^\(function /);
  assert.ok(themeScript.endsWith(`)(${JSON.stringify(THEME_KEY)})`));
  assert.equal(THEME_KEY, "ledger:theme");
});

test("never chosen: follows the device live, with no data-theme", () => {
  const tab = page();
  assert.deepEqual(tab.state(), { dark: false, theme: null });
  // Nothing is drawn at boot, so nothing fades and no style is read.
  assert.ok(
    tab.log.every(({ kind, fading }) => kind === "write" && fading === null),
  );
  assert.equal(tab.fades.length, 0);
  assert.equal(tab.registered.length, 0);
  fades(tab, () => tab.device(true));
  assert.deepEqual(tab.state(), { dark: true, theme: null });
  fades(tab, () => tab.device(false));
  assert.deepEqual(tab.state(), { dark: false, theme: null });
  assert.equal(tab.store.size, 0, "nothing was stored");

  assert.deepEqual(page({ dark: true }).state(), { dark: true, theme: null });
});

test("chosen at boot: applied at once, and the device is ignored", () => {
  const dark = page({ store: stored("dark") });
  assert.deepEqual(dark.state(), { dark: true, theme: "dark" });
  assert.equal(dark.fades.length, 0);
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
  // Still one set of listeners: one fade, and one write each, per switch.
  fades(tab, () => tab.choose("light"));
  assert.deepEqual(tab.state(), { dark: false, theme: "light" });
  // It applies the choice made since, not the one the page opened with.
  tab.redraw();
  tab.boot();
  assert.deepEqual(tab.state(), { dark: false, theme: "light" });
});

test("a junk value is read as System", () => {
  for (const junk of ["blue", "", "Dark", "system", " dark"]) {
    const tab = page({ store: stored(junk), dark: true });
    assert.deepEqual(tab.state(), { dark: true, theme: null }, junk);
    fades(tab, () => tab.device(false));
    assert.deepEqual(tab.state(), { dark: false, theme: null }, junk);
  }
});

test("a pick applies at once, fades and is remembered", () => {
  const store = new Map<string, string>();
  const tab = page({ store });
  fades(tab, () => tab.choose("dark"));
  assert.deepEqual(tab.state(), { dark: true, theme: "dark" });
  assert.deepEqual([...store], [[THEME_KEY, "dark"]]);

  fades(tab, () => tab.choose("light"));
  assert.deepEqual(tab.state(), { dark: false, theme: "light" });
  assert.deepEqual([...store], [[THEME_KEY, "light"]]);

  // System removes the key and follows the device again.
  fades(tab, () => tab.choose("system"));
  assert.deepEqual(tab.state(), { dark: false, theme: null });
  assert.equal(store.size, 0);
  fades(tab, () => tab.device(true));
  assert.deepEqual(tab.state(), { dark: true, theme: null });

  // A reload opens on what was chosen: here, System on a dark device.
  fades(tab, () => tab.choose("light"));
  assert.deepEqual(page({ store, dark: true }).state(), {
    dark: false,
    theme: "light",
  });
});

test("the same pick changes nothing, and an unknown one is System", () => {
  const store = stored("dark");
  const tab = page({ store });
  tab.choose("dark");
  assert.deepEqual(tab.state(), { dark: true, theme: "dark" });
  assert.deepEqual([...store], [[THEME_KEY, "dark"]]);

  tab.choose("blue" as ThemeChoice);
  assert.deepEqual(tab.state(), { dark: false, theme: null });
  assert.equal(store.size, 0);
});

test("another tab's write, removal or clear() is followed", () => {
  const store = new Map<string, string>();
  const other = page({ store });
  const tab = page({ store });

  other.choose("dark");
  fades(tab, () => tab.otherTab(THEME_KEY));
  assert.deepEqual(tab.state(), { dark: true, theme: "dark" });

  other.choose("light");
  fades(tab, () => tab.otherTab(THEME_KEY));
  assert.deepEqual(tab.state(), { dark: false, theme: "light" });

  // Removed: System, which follows the device again.
  other.choose("system");
  fades(tab, () => tab.otherTab(THEME_KEY));
  assert.deepEqual(tab.state(), { dark: false, theme: null });
  fades(tab, () => tab.device(true));
  assert.deepEqual(tab.state(), { dark: true, theme: null });

  other.choose("light");
  fades(tab, () => tab.otherTab(THEME_KEY));
  assert.deepEqual(tab.state(), { dark: false, theme: "light" });
  // clear() reports no key at all.
  store.clear();
  fades(tab, () => tab.otherTab(null));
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

    fades(tab, () => tab.choose("light"));
    assert.deepEqual(tab.state(), { dark: false, theme: "light" });
    assert.equal(store.size, 0, "nothing could be stored");
    tab.device(false);
    tab.device(true);
    assert.deepEqual(tab.state(), { dark: false, theme: "light" });
    // A storage event it cannot read keeps the tab's own choice.
    tab.otherTab(THEME_KEY);
    assert.deepEqual(tab.state(), { dark: false, theme: "light" });

    // The next page knows nothing of it: System, dark again.
    assert.deepEqual(page({ store, dark: true, refuse }).state(), {
      dark: true,
      theme: null,
    });
  }
});

test("the tokens that fade are the colours .dark sets, found once", () => {
  const tab = page();
  fades(tab, () => tab.choose("dark"));
  fades(tab, () => tab.choose("light"));
  assert.deepEqual(
    tab.registered,
    Object.keys(DARK).map((name) => ({
      name,
      syntax: "<color>",
      inherits: true,
      initialValue: "transparent",
    })),
  );
});

test("a switch during a fade sets off from the colours on screen", () => {
  const tab = page();
  const first = starts(tab, () => tab.choose("dark"));
  const second = starts(tab, () => tab.choose("light"));
  assert.equal(
    second.frames[0]["--background"],
    `halfway(${LIGHT["--background"]}, ${DARK["--background"]})`,
  );
  // The first one's end was already on its way: it is not the second's.
  first.finish();
  assert.equal(tab.fading(), "");
  second.finish();
  assert.equal(tab.fading(), null);
  assert.deepEqual(tab.state(), { dark: false, theme: "light" });
});

test("no time: reduced motion, and a tab in the background", () => {
  const atOnce = { ...FADE, duration: 0 };
  const still = page({ still: true });
  fades(still, () => still.choose("dark"), atOnce);
  assert.deepEqual(still.state(), { dark: true, theme: "dark" });

  const tab = page({ hidden: true });
  fades(tab, () => tab.device(true), atOnce);
  assert.deepEqual(tab.state(), { dark: true, theme: null });
  // In the foreground again, it fades like any other.
  tab.document.visibilityState = "visible";
  fades(tab, () => tab.device(false));
});

test("a browser that cannot register a colour still switches", () => {
  const tab = page({ registers: false });
  tab.choose("dark");
  assert.deepEqual(tab.state(), { dark: true, theme: "dark" });
  assert.deepEqual([...tab.store], [[THEME_KEY, "dark"]]);
  assert.deepEqual(tab.fades[0].frames, [{}, {}]);
  tab.fades[0].finish();
  assert.equal(tab.fading(), null);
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
