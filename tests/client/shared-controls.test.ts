import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EncryptionSwitch } from "../../src/components/app/email-settings";
import { FeedUrlCopy } from "../../src/components/app/feed-url-copy";
import { StripOrderToggle } from "../../src/components/app/strip-order";
import { ThemeSwitch } from "../../src/components/app/theme-switch";
import { Button } from "../../src/components/ui/button";
import { Name } from "../../src/components/ui/words";

/*
 * What the server sends for the controls that moved onto the shared components
 * (ticket 8), before any script runs: a control that is unavailable says so and
 * keeps its reason, and every switch arrives with its choice made and its thumb
 * under it.
 */

// The opening tags of `name`, each as its attributes.
const tags = (html: string, name: string) =>
  [...html.matchAll(new RegExp(`<${name}\\b([^>]*)>`, "g"))].map(
    ([, attributes]) =>
      Object.fromEntries(
        [...attributes.matchAll(/([\w-]+)="([^"]*)"/g)].map(
          ([, key, value]) => [key, value],
        ),
      ),
  );

test("a blocked record's copy link is no `disabled` button, and says why to a screen reader and to the pointer", () => {
  const html = renderToStaticMarkup(
    React.createElement(FeedUrlCopy, {
      url: "https://geofeed.example/geofeed/as64500.csv",
      disabled: true,
    }),
  );
  const [button, ...others] = tags(html, "button");
  assert.equal(others.length, 0);
  // Its name and its hint are texts in it (`IconButton`), and the hint is the
  // title of the layer that covers it too, for the pointer.
  const {
    "data-slot": slot,
    "aria-labelledby": name,
    "aria-describedby": hint,
    ...rest
  } = button;
  assert.equal(slot, "button");
  const text = (id: string) =>
    new RegExp(`<span id="${id}"[^>]*>([^<]*)</span>`).exec(html)?.[1];
  assert.equal(text(name), "Public link unavailable while blocked");
  assert.equal(text(hint), "Unavailable while blocked");
  assert.deepEqual(
    tags(html, "span").filter((span) => "title" in span),
    [
      {
        "aria-hidden": "true",
        title: "Unavailable while blocked",
        class: "absolute size-[inherit] rounded-[inherit]",
      },
    ],
  );
  // The rest is what it was before the shared Button, so it is not `disabled`:
  // it can still be focused.
  assert.deepEqual(rest, {
    type: "button",
    "aria-disabled": "true",
    class:
      "inline-flex size-6 shrink-0 items-center justify-center rounded-[6px] transition-colors duration-[120ms] cursor-not-allowed text-ink-tertiary hover:bg-transparent hover:text-ink-tertiary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-[6px] focus-visible:ring-accent-soft",
  });
});

// `visibility: hidden` would do for every page that comes in one piece. But with
// a screen reader on, WebKit takes no name from such a text once it is streamed
// in after the page, which is how a slow Overview comes.
test("a hidden name is only transparent, and nobody meets it but through what it names", () => {
  const name = { id: "log", children: "Operator log" };
  const html = renderToStaticMarkup(React.createElement(Name, name));
  assert.deepEqual(tags(html, "span"), [
    { id: "log", "aria-hidden": "true", inert: "", class: "heard-only" },
  ]);
});

test("a bare Button has the caller's look and no other, so a disabled one still shows its title", () => {
  const [button] = tags(
    renderToStaticMarkup(
      React.createElement(
        Button,
        {
          variant: "bare",
          className: "size-7 px-1 px-2",
          disabled: true,
          title: "Unavailable while blocked",
        },
        "Sync",
      ),
    ),
    "button",
  );
  assert.equal(button.class, "size-7 px-1 px-2");
  assert.equal(button.type, "button");
  assert.equal(button.disabled, "");
  assert.equal(button.title, "Unavailable while blocked");
});

// A switch as the server draws it: the place of the chosen item, which is the
// one tab stop too, and what puts the thumb there.
function drawn(html: string) {
  assert.equal(
    tags(html, "div").filter((d) => d.role === "radiogroup").length,
    1,
  );
  const items = tags(html, "button").filter(({ role }) => role === "radio");
  const chosen = items.flatMap((item, at) =>
    item["aria-checked"] === "true" ? [at] : [],
  );
  assert.deepEqual(
    items.flatMap((item, at) => (item.tabindex === "0" ? [at] : [])),
    items.some((item) => "disabled" in item) ? [] : chosen,
    "Tab stops on the chosen item, and nowhere in a disabled switch",
  );
  assert.equal(chosen.length, 1);
  const thumbs = tags(html, "span").filter(
    (span) => span["data-slot"] === "segmented-control-thumb",
  );
  assert.equal(thumbs.length, 1);
  assert.equal(thumbs[0]["aria-hidden"], "true");
  return {
    at: chosen[0],
    of: items.length,
    thumb: /^transform:translateX\(calc\((.+) \* 100%\)\)$/.exec(
      thumbs[0].style,
    )?.[1],
    disabled: items.filter((item) => "disabled" in item).length,
  };
}

test("Strip order arrives with the remembered order chosen and the thumb under it", () => {
  for (const [initial, at] of [
    ["address", 0],
    ["location", 1],
  ] as const)
    assert.deepEqual(
      drawn(
        renderToStaticMarkup(
          React.createElement(StripOrderToggle, { initial }),
        ),
      ),
      { at, of: 2, thumb: String(at), disabled: 0 },
      initial,
    );
});

test("Encryption arrives with its thumb under the saved kind, and stands still while busy", () => {
  for (const disabled of [false, true])
    for (const [mode, at] of [
      ["tls", 0],
      ["starttls", 1],
    ] as const)
      assert.deepEqual(
        drawn(
          renderToStaticMarkup(
            React.createElement(EncryptionSwitch, {
              mode,
              disabled,
              describedBy: "note",
              onChoose: () => assert.fail("nothing was pressed"),
            }),
          ),
        ),
        { at, of: 2, thumb: String(at), disabled: disabled ? 2 : 0 },
        `${mode}, disabled: ${disabled}`,
      );
});

test("Theme arrives with its thumb where the head script says, not where React will", () => {
  const html = renderToStaticMarkup(
    React.createElement(ThemeSwitch, {
      collapsed: false,
      fade: "",
      className: "",
      buttonClassName: "",
    }),
  );
  // The server cannot know the choice, so its own is System; `--theme-at`, set
  // before the first paint, puts the thumb under the real one.
  assert.deepEqual(drawn(html), {
    at: 2,
    of: 3,
    thumb: "var(--theme-at)",
    disabled: 0,
  });
  assert.deepEqual(
    tags(html, "button")
      .filter(({ role }) => role === "radio")
      .map((item) => [item["data-theme-pick"], item["aria-label"], item.title]),
    [
      ["light", "Light", "Light"],
      ["dark", "Dark", "Dark"],
      ["system", "System", "System"],
    ],
  );
});
