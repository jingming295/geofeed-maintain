/*
 * Theme (DESIGN.md "Components · Theme"): Light, Dark or System, remembered in
 * this browser under `ledger:theme` in localStorage. System is the absence of
 * the key, so a browser that never chose looks exactly as before: it follows
 * the device, live.
 *
 * The applied state is three things: `html.dark` (the tokens), `html[data-theme]`
 * ("light" or "dark" for a choice, absent for System; the control's icon and
 * value are drawn from it by CSS) and the stored key. One writer owns all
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
 * A switch changes every colour at once: every apply after the first runs
 * under a sheet that turns transitions off, forces the new styles to be
 * computed while it is there, and drops it on the next frame, when nothing is
 * left to transition. The boot apply needs none: nothing has been drawn yet.
 */
export function bootTheme(key: string): void {
  const again = Reflect.get(document, key);
  if (again) return again();
  const root = document.documentElement;
  const media = window.matchMedia("(prefers-color-scheme: dark)");

  function read(fallback: string): string {
    try {
      const value = window.localStorage.getItem(key);
      return value === "light" || value === "dark" ? value : "system";
    } catch {
      return fallback;
    }
  }

  let choice = read("system");

  function apply(quiet: boolean) {
    const calm = quiet ? document.createElement("style") : null;
    if (calm) {
      calm.textContent = "*,*::before,*::after{transition:none!important}";
      document.head.appendChild(calm);
    }
    root.classList.toggle(
      "dark",
      choice === "dark" || (choice === "system" && media.matches),
    );
    if (choice === "system") root.removeAttribute("data-theme");
    else root.setAttribute("data-theme", choice);
    if (calm) {
      window.getComputedStyle(root).getPropertyValue("color-scheme");
      window.requestAnimationFrame(() => calm.remove());
    }
  }

  apply(false);
  Reflect.set(document, key, () => apply(false));

  media.addEventListener("change", () => {
    if (choice === "system") apply(true);
  });
  window.addEventListener("storage", (event) => {
    if (event.key !== null && event.key !== key) return;
    choice = read(choice);
    apply(true);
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
    apply(true);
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
 * the icon and value the control shows before hydration come from CSS instead.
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
