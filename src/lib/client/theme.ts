/*
 * Theme (DESIGN.md "Components · Theme"): Light, Dark or System, remembered in
 * this browser under `ledger:theme` in localStorage. System is the absence of
 * the key, so a browser that never chose looks exactly as before: it follows
 * the device, live.
 *
 * The applied state is three things: `html.dark` (the tokens), `html[data-theme]`
 * ("light" or "dark" for a choice, absent for System; CSS draws from it which
 * button the control shows as chosen) and the stored key. One writer owns all
 * three: the boot script below, which the root layout inlines into <head>, so
 * it runs before the first paint on every page, identity pages included. (A
 * page React draws whole in the browser gets it from
 * `components/app/theme-boot.tsx`.) React only asks it for a change
 * (`chooseTheme`) and reads `html[data-theme]` (`themeStore`).
 */

export type ThemeChoice = "light" | "dark" | "system";

export const THEME_KEY = "ledger:theme";

/** A stored or applied value as a choice: anything but light or dark is System. */
export function parseTheme(value: unknown): ThemeChoice {
  return value === "light" || value === "dark" ? value : "system";
}

/**
 * What a click on the one-button control chooses: from System the look the
 * device does not have, so the first click always shows; then the device's own
 * look; then System again.
 */
export function nextTheme(
  choice: ThemeChoice,
  deviceDark: boolean,
): ThemeChoice {
  const device = deviceDark ? "dark" : "light";
  const other = deviceDark ? "light" : "dark";
  if (choice === "system") return other;
  return choice === other ? device : "system";
}

/*
 * The boot script. It is inlined with `toString()`, so it must not reference
 * module scope: its one constant, the key, comes in as the argument (it also
 * names the custom event `chooseTheme` dispatches), and it parses the value
 * itself instead of calling `parseTheme`. It sets itself up once per document:
 * a later call, from the bundle (`ThemeBoot`), only applies the choice again.
 *
 * It reads the key (a refused read is System), applies it, then listens to
 * three things: the device, which only System follows; `storage`, when another
 * tab writes or removes the key or clears the storage (`key` null), on which it
 * reads the key again; and this tab's own switch, which it persists
 * best-effort (System removes the key) and applies even when storage refuses.
 *
 * A switch fades the whole page: the colour tokens themselves run from their old
 * values to their new ones on <html>, and everything on the page is drawn from
 * them. So the page stays live: a click lands during the fade as at any other
 * time, and a switch in the middle of one sets off from the colours on screen.
 * `html[data-theme-fade]` is there as long as it runs and turns every other
 * transition off (globals.css), or an element that eases its own colours would
 * trail behind. It takes no time where nobody sees it (a tab in the background)
 * or asked for none (reduced motion): then everything changes at once, and the
 * attribute says "none", which stops the control's own thumb and icons too. The
 * boot apply needs none of this: nothing has been drawn yet.
 */
export function bootTheme(key: string): void {
  const again = Reflect.get(document, key);
  if (again) return again();
  const root = document.documentElement;
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const still = window.matchMedia("(prefers-reduced-motion: reduce)");

  function read(fallback: string): string {
    try {
      const value = window.localStorage.getItem(key);
      return value === "light" || value === "dark" ? value : "system";
    } catch {
      return fallback;
    }
  }

  let choice = read("system");
  let fade: Animation | undefined;
  const tokens = new Set<string>();

  function apply() {
    root.classList.toggle(
      "dark",
      choice === "dark" || (choice === "system" && media.matches),
    );
    if (choice === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", choice);
  }

  // The colour tokens are whatever `.dark` sets to a colour. A browser can only
  // run a custom property from one value to another once it knows it is a colour.
  function findTokens() {
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) {
          const { selectorText, style } = rule as CSSStyleRule;
          if (selectorText !== ".dark") continue;
          for (const name of style) {
            if (!name.startsWith("--") || tokens.has(name)) continue;
            if (!CSS.supports("color", style.getPropertyValue(name))) continue;
            CSS.registerProperty({
              name,
              syntax: "<color>",
              inherits: true,
              initialValue: "transparent",
            });
            tokens.add(name);
          }
        }
      } catch {
        // Another origin's sheet, which cannot be read, or a browser that
        // cannot register: what is not found changes at once.
      }
    }
  }

  // Every colour token as it is on screen now, halfway through a fade too.
  // Reading them also computes the styles of the whole page.
  function colours() {
    const style = window.getComputedStyle(root);
    return Object.fromEntries(
      [...tokens].map((name) => [name, style.getPropertyValue(name)]),
    );
  }

  function change() {
    if (tokens.size === 0) findTokens();
    const seen = document.visibilityState === "visible" && !still.matches;
    const from = colours();
    fade?.cancel();
    root.setAttribute("data-theme-fade", seen ? "" : "none");
    apply();
    const mine = root.animate([from, colours()], {
      duration: seen ? 240 : 0,
      easing: "ease-in-out",
    });
    fade = mine;
    mine.onfinish = () => {
      if (fade !== mine) return;
      // The last step, a big one on a slow device, is also taken before the
      // other transitions are back.
      colours();
      root.removeAttribute("data-theme-fade");
    };
  }

  apply();
  Reflect.set(document, key, apply);

  media.addEventListener("change", () => {
    if (choice === "system") change();
  });
  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== key) return;
    choice = read(choice);
    change();
  });
  window.addEventListener(key, (event) => {
    const next = (event as CustomEvent).detail;
    choice = next === "light" || next === "dark" ? next : "system";
    try {
      if (choice === "system") window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, choice);
    } catch {
      // Not remembered: this tab still switches, and the next page opens on
      // System again.
    }
    change();
  });
}

/** What the root layout puts in <head>: the boot script, called with the key. */
export const themeScript = `(${bootTheme})(${JSON.stringify(THEME_KEY)})`;

/** Asks the boot script to apply and remember `next`. */
export function chooseTheme(next: ThemeChoice) {
  window.dispatchEvent(new CustomEvent(THEME_KEY, { detail: next }));
}

/*
 * The applied choice for `useSyncExternalStore`, read from `html[data-theme]`,
 * which only the boot script writes, so the control follows every change: its
 * own, another tab's. The server cannot know it, so its snapshot is System;
 * which button looks chosen before hydration comes from CSS instead.
 */
export const themeStore = {
  subscribe(callback: () => void) {
    const observer = new MutationObserver(callback);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  },
  get: (): ThemeChoice =>
    parseTheme(document.documentElement.getAttribute("data-theme")),
  getServer: (): ThemeChoice => "system",
};
