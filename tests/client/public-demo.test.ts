import assert from "node:assert/strict";
import test from "node:test";
import { isValidElement } from "react";
import {
  nothingChosen,
  scene,
  walk,
  type DemoMove,
  type DemoState,
} from "../../src/components/public/demo-state";
import {
  announcedBlocks,
  demoNetwork,
  places,
  publicFile,
  registryEntry,
  shopAddress,
  type City,
} from "../../src/content/demo";
import { home as englishHome } from "../../src/content/home.en";
import { home as chineseHome } from "../../src/content/home.zh";
import {
  publicLanguages,
  type PublicLanguage,
} from "../../src/content/public-pages";
import type { HomeWords } from "../../src/content/words";

/*
 * Epic 11, ticket 2: the landing page's demonstration without a browser. Every
 * state a visitor can be in, every move from each of them, and what each shows
 * and lets one press, for the four places and in every language. What is
 * expected is typed here from the two tables of EXPERIENCE.md "演示". The
 * sentences are not repeated: they are `src/content/`, and may change there
 * alone. How it all looks, moves and sounds is `tests/browser/public-pages.ts`.
 */

const wordsOf: Record<PublicLanguage, HomeWords["demo"]> = {
  en: englishHome.demo,
  zh: chineseHome.demo,
};

type Phase = DemoState["phase"];
const phases: Phase[] = ["idle", "picked", "busy", "live", "waiting", "read"];
const cities = places.map(({ city }) => city);
const stateOf = (phase: Phase, city: City): DemoState =>
  phase === "idle" ? nothingChosen : { phase, city };

// Nothing chosen, and the five states each of the four places goes through.
const everyState = [
  nothingChosen,
  ...cities.flatMap((city) =>
    phases.slice(1).map((phase) => stateOf(phase, city)),
  ),
];

/** The table of the four places; the counts are Germany, Malaysia, Brazil, Other. */
// prettier-ignore
const expected: Record<City, { line: string; shop: string[]; tone: number; counts: number[] }> = {
  frankfurt:   { line: "203.0.113.0/24,DE,DE-HE,Frankfurt,",    shop: ["de", "Deutsch · €", "Regenschirm", "22,90 €", "Lieferung nach Deutschland"],          tone: 1, counts: [12, 7, 5, 4] },
  singapore:   { line: "203.0.113.0/24,SG,SG-01,Singapore,",    shop: ["en", "English · S$", "Umbrella", "S$32.00", "Ships to Singapore"],                     tone: 3, counts: [11, 7, 5, 5] },
  saoPaulo:    { line: "203.0.113.0/24,BR,BR-SP,São Paulo,",    shop: ["pt-BR", "Português · R$", "Guarda-chuva", "R$ 119,00", "Entrega no Brasil"],         tone: 3, counts: [11, 7, 6, 4] },
  kualaLumpur: { line: "203.0.113.0/24,MY,MY-14,Kuala Lumpur,", shop: ["ms", "Bahasa Melayu · RM", "Payung", "RM99.00", "Penghantaran ke Malaysia"],         tone: 2, counts: [11, 8, 5, 4] },
};
const countsBefore = [11, 7, 5, 5];
const shopBefore = [
  "en",
  "English · US$",
  "Umbrella",
  "$24.00",
  "Ships to the United States",
];

/** The table of the six states: what is lit, what the file says, what can be pressed. */
type Row = {
  lit: 1 | 2 | 3;
  version: string;
  /** What is in front of the file's five lines. */
  marks: string[];
  places: string;
  publish: [label: keyof HomeWords["demo"]["buttons"], press: string];
  skip: [label: keyof HomeWords["demo"]["buttons"], press: string];
  /** The one blue button. */
  blue: "publish" | "skip" | null;
};
const asBefore = ["", "›", "", "", ""];
const change = ["", "−", "+", "", ""];
const asAfter = ["", "", "", "", ""];
// prettier-ignore
const rows: Record<Phase, Row> = {
  idle:    { lit: 1, version: "v3",      marks: asBefore, places: "ready", publish: ["publish", "off"],   skip: ["skip", "off"],    blue: null },
  picked:  { lit: 2, version: "v3 → v4", marks: change,   places: "ready", publish: ["publish", "ready"], skip: ["skip", "off"],    blue: "publish" },
  busy:    { lit: 2, version: "v3 → v4", marks: change,   places: "busy",  publish: ["busy", "busy"],     skip: ["skip", "off"],    blue: null },
  live:    { lit: 3, version: "v4",      marks: asAfter,  places: "off",   publish: ["published", "off"], skip: ["skip", "ready"],  blue: "skip" },
  waiting: { lit: 3, version: "v4",      marks: asAfter,  places: "off",   publish: ["published", "off"], skip: ["skip", "busy"],   blue: null },
  read:    { lit: 3, version: "v4",      marks: asAfter,  places: "off",   publish: ["published", "off"], skip: ["again", "ready"], blue: null },
};

test("a move leads where it should from every state, and one at the wrong time changes nothing", () => {
  const leadsTo: Record<Phase, Partial<Record<DemoMove["type"], Phase>>> = {
    idle: { pick: "picked" },
    picked: { pick: "picked", publish: "busy" },
    busy: { published: "live" },
    live: { skip: "waiting" },
    waiting: { visited: "read" },
    read: { restart: "idle" },
  };
  const everyMove: DemoMove[] = [
    ...cities.map((city) => ({ type: "pick", city }) as const),
    { type: "publish" },
    { type: "published" },
    { type: "skip" },
    { type: "visited" },
    { type: "restart" },
  ];
  assert.equal(everyState.length, 21);
  for (const state of everyState)
    for (const move of everyMove) {
      const label = `${JSON.stringify(state)} ${JSON.stringify(move)}`;
      const next = leadsTo[state.phase][move.type];
      const chosen = "city" in state ? state.city : undefined;
      const city = "city" in move ? move.city : chosen;
      // The place that is chosen already is nothing new.
      if (!next || (move.type === "pick" && city === chosen))
        assert.equal(walk(state, move), state, label);
      else assert.deepEqual(walk(state, move), stateOf(next, city!), label);
    }
});

test("a walk goes through all six states and ends where it began, whichever place is chosen", () => {
  for (const city of cities) {
    const moves: DemoMove[] = [
      { type: "pick", city },
      { type: "publish" },
      { type: "published" },
      { type: "skip" },
      { type: "visited" },
      { type: "restart" },
    ];
    let state = nothingChosen;
    const seen = [state.phase];
    for (const move of moves) seen.push((state = walk(state, move)).phase);
    assert.deepEqual(seen, [...phases, "idle"], city);
    assert.equal(state, nothingChosen, city);
  }
  // Until it is published, another place takes the first one's.
  const changed = walk(
    walk(nothingChosen, { type: "pick", city: "frankfurt" }),
    { type: "pick", city: "singapore" },
  );
  assert.deepEqual(changed, { phase: "picked", city: "singapore" });
});

test("every state lights, writes, draws and lets one press what the tables say", () => {
  assert.deepEqual(cities, Object.keys(expected));
  for (const language of publicLanguages)
    for (const state of everyState) {
      const words = wordsOf[language];
      const label = `${language} ${JSON.stringify(state)}`;
      const now = scene(state, words);
      const row = rows[state.phase];
      const to = "city" in state ? expected[state.city] : undefined;
      const published = row.lit === 3;

      assert.equal(now.step, row.lit, label);
      assert.equal(now.published, published, label);

      // The public file: always five lines, whatever happens to one of them.
      assert.equal(now.file.version, row.version, label);
      assert.deepEqual(
        now.file.lines.map(({ sign = "" }) => sign),
        row.marks,
        label,
      );
      const moved = "203.0.113.0/24,US,US-OH,Columbus,";
      assert.deepEqual(
        now.file.lines.map(({ text }) => text),
        [
          "198.51.100.0/24,SG,SG-01,Singapore,",
          ...(to && !published ? [moved, to.line] : [to?.line ?? moved]),
          "2001:db8:a::/48,DE,DE-HE,Frankfurt,",
          "2001:db8:b::/48,DE,DE-HE,Frankfurt,",
          "2001:db8:c::/48,DE,DE-HE,Frankfurt,",
        ].slice(0, 5),
        label,
      );

      // The strip and its legend: 28 blocks, and one of them changes sides.
      assert.equal(
        now.moving,
        published ? to!.tone : to ? "changing" : "asked",
        label,
      );
      assert.deepEqual(
        now.legend.map(({ country }) => country),
        ["germany", "malaysia", "brazil", "other"],
        label,
      );
      const counts = now.legend.map(({ blocks }) => blocks);
      assert.deepEqual(counts, published ? to!.counts : countsBefore, label);
      assert.equal(
        counts.reduce((sum, each) => sum + each, 0),
        28,
        label,
      );

      // The shop greets the customers only once it has read the file.
      const { lang, greeting, item, price, delivery } = now.shop;
      assert.deepEqual(
        [lang, greeting, item, price, delivery],
        state.phase === "read" ? to!.shop : shopBefore,
        label,
      );

      // What can be pressed, and the one blue button.
      assert.deepEqual(
        now.places,
        {
          chosen: "city" in state ? state.city : undefined,
          press: row.places,
        },
        label,
      );
      for (const button of ["publish", "skip"] as const) {
        const [name, press] = row[button];
        assert.deepEqual(
          now[button],
          { label: words.buttons[name], press, blue: row.blue === button },
          `${label} ${button}`,
        );
      }
    }
});

test("each step says its sentence, over the file, over the shop and out loud, with every name filled in", () => {
  for (const language of publicLanguages)
    for (const { city, country } of places) {
      const words = wordsOf[language];
      const told = phases.map((phase) => scene(stateOf(phase, city), words));
      const { step2, step3, spoken } = words;
      const land = words.countries[country];
      const { place, language: tongue, currency } = words.said[city];
      const label = `${language} ${city}`;
      assert.deepEqual(
        told.map(({ file }) => file.says),
        [step2.idle, step2.picked, step2.busy, step2.live].concat(
          step2.live,
          step2.live,
        ),
        label,
      );
      assert.deepEqual(
        told.map(({ shop }) => shop.says),
        [step3.idle, step3.idle, step3.idle, step3.live, step3.live].concat(
          step3.read.replace("{country}", land),
        ),
        label,
      );
      // Skipping adds nothing to what was said, and starting over says nothing.
      assert.deepEqual(
        told.map(({ spoken }) => spoken),
        [
          "",
          spoken.picked
            .replace("{block}", "203.0.113.0/24")
            .replace("{place}", place),
          spoken.busy,
          spoken.live,
          undefined,
          spoken.read
            .replace("{country}", land)
            .replace("{language}", tongue)
            .replace("{currency}", currency),
        ],
        label,
      );
      // A place is said by both its names, and by one if they are the same.
      assert.ok(place.includes(words.cities[city]), label);
      assert.ok(place.includes(land), label);
    }
});

test("the sentences have the same open slots in every language, and none is left open", () => {
  // Elements have no slots: only strings are filled in by the script.
  const slots = (value: unknown, path = ""): [string, string[]][] => {
    if (typeof value === "string") {
      const names = [...value.matchAll(/\{([^{}]*)\}/g)].map(
        ([, name]) => name,
      );
      assert.equal(value.split(/[{}]/).length, 2 * names.length + 1, value);
      return names.length ? [[path, names.sort()]] : [];
    }
    if (typeof value !== "object" || value === null || isValidElement(value))
      return [];
    return Object.entries(value).flatMap(([key, each]) =>
      slots(each, path ? `${path}.${key}` : key),
    );
  };
  for (const language of publicLanguages) {
    assert.deepEqual(
      Object.fromEntries(slots(wordsOf[language])),
      {
        "step3.read": ["country"],
        "spoken.picked": ["block", "place"],
        "spoken.read": ["country", "currency", "language"],
      },
      language,
    );
    for (const state of everyState) {
      const label = `${language} ${JSON.stringify(state)}`;
      for (const text of texts(scene(state, wordsOf[language]))) {
        assert.doesNotMatch(text, /[{}]|undefined|\[object/, label);
        if (text !== "") assert.equal(text, text.trim(), label);
      }
    }
  }
});

test("what the demonstration writes is made of numbers, blocks and names kept for examples", () => {
  const everything = [
    demoNetwork,
    publicFile.name,
    shopAddress,
    ...announcedBlocks,
    ...registryEntry.map(({ value }) => value),
    ...publicLanguages.flatMap((language) =>
      everyState.flatMap((state) => texts(scene(state, wordsOf[language]))),
    ),
  ];
  // RFC 5398, RFC 5737, RFC 3849 and RFC 2606.
  const text = everything.join("\n");
  assert.deepEqual([...new Set(text.match(/\bAS\d+/g))], ["AS64496"]);
  const found = (pattern: RegExp) =>
    [...new Set([...text.matchAll(pattern)].map(([each]) => each))].sort();
  for (const address of found(/\b\d+\.\d+\.\d+\.\d+/g))
    assert.match(address, /^(192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/);
  for (const address of found(/\b[\da-f]{4}:[\da-f:]+/g))
    assert.match(address, /^2001:db8:/);
  assert.deepEqual(found(/\b[\w-]+\.example\b/g), [
    "geofeed.example",
    "shop.example",
  ]);
  assert.doesNotMatch(text, /\.(com|net|org|io)\b/);

  // Five columns, as RFC 8805 has them, the region inside its own country.
  for (const { city, country, entry, shop } of places) {
    assert.match(entry, /^([A-Z]{2}),\1-[A-Z\d]+,[^,]+$/, city);
    // The file writes the city as the English page does.
    assert.equal(entry.split(",")[2], englishHome.demo.cities[city]);
    // The language is one a browser and a screen reader know.
    assert.deepEqual(Intl.getCanonicalLocales(shop.lang), [shop.lang], country);
  }
});

/** Every piece of text in what a state shows. */
function texts(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (typeof value !== "object" || value === null) return [];
  return Object.values(value).flatMap(texts);
}
