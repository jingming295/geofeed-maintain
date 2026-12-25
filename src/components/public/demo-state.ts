import {
  legend,
  movingBlock,
  places,
  publicFile,
  shopBefore,
  type City,
  type Country,
  type Tone,
} from "@/content/demo";
import type { HomeWords } from "@/content/words";

/*
 * The landing page's demonstration without a browser: the six states a visitor
 * walks through, what leads from one to the next, and what each of them shows
 * and lets one press (epic 11, EXPERIENCE.md "演示"). `demo.tsx` draws it.
 */
type Words = HomeWords["demo"];

export type DemoState =
  | { phase: "idle" }
  | { phase: "picked" | "busy" | "live" | "waiting" | "read"; city: City };

export type DemoMove =
  | { type: "pick"; city: City }
  // Pressed, and out 0.9 seconds later.
  | { type: "publish" }
  | { type: "published" }
  // Pressed, and the shop has been by 0.9 seconds later.
  | { type: "skip" }
  | { type: "visited" }
  | { type: "restart" };

export const nothingChosen: DemoState = { phase: "idle" };

/** Where a move leads. One that the state does not allow changes nothing. */
export function walk(state: DemoState, move: DemoMove): DemoState {
  switch (move.type) {
    case "pick":
      if (state.phase !== "idle" && state.phase !== "picked") return state;
      if (state.phase === "picked" && state.city === move.city) return state;
      return { phase: "picked", city: move.city };
    case "publish":
      return state.phase === "picked" ? { ...state, phase: "busy" } : state;
    case "published":
      return state.phase === "busy" ? { ...state, phase: "live" } : state;
    case "skip":
      return state.phase === "live" ? { ...state, phase: "waiting" } : state;
    case "visited":
      return state.phase === "waiting" ? { ...state, phase: "read" } : state;
    case "restart":
      return state.phase === "read" ? nothingChosen : state;
  }
}

/** Neither a busy control nor one that is off can be pressed; busy keeps the focus. */
export type Press = "ready" | "busy" | "off";

type Phase = {
  /** The step it is the visitor's turn to take. */
  step: 1 | 2 | 3;
  /** Which of its sentences steps 2 and 3 say. */
  file: "idle" | "picked" | "busy" | "live";
  shop: "idle" | "live" | "read";
  places: Press;
  publish: [label: keyof Words["buttons"], press: Press];
  skip: [label: keyof Words["buttons"], press: Press];
  /** The one blue button, if there is one. */
  blue?: "publish" | "skip";
};

// prettier-ignore
const phases: Record<DemoState["phase"], Phase> = {
  idle:    { step: 1, file: "idle",   shop: "idle", places: "ready", publish: ["publish", "off"],    skip: ["skip", "off"] },
  picked:  { step: 2, file: "picked", shop: "idle", places: "ready", publish: ["publish", "ready"],  skip: ["skip", "off"],   blue: "publish" },
  busy:    { step: 2, file: "busy",   shop: "idle", places: "busy",  publish: ["busy", "busy"],      skip: ["skip", "off"] },
  live:    { step: 3, file: "live",   shop: "live", places: "off",   publish: ["published", "off"],  skip: ["skip", "ready"], blue: "skip" },
  waiting: { step: 3, file: "live",   shop: "live", places: "off",   publish: ["published", "off"],  skip: ["skip", "busy"] },
  read:    { step: 3, file: "live",   shop: "read", places: "off",   publish: ["published", "off"],  skip: ["again", "ready"] },
};

/** How the strip draws the block that moves; a tone is its new country's gray. */
export type Moving = "asked" | "changing" | Tone;

/** A line of the public file, and the mark that says what is going on with it. */
export type FileLine = { text: string; sign?: "›" | "−" | "+"; moving?: true };

/** Everything the demonstration shows in one state, in the page's own words. */
export function scene(state: DemoState, words: Words) {
  const now = phases[state.phase];
  const place = state.phase === "idle" ? undefined : placeOf(state.city);
  const published = now.step === 3;
  const button = (name: "publish" | "skip") => ({
    label: words.buttons[now[name][0]],
    press: now[name][1],
    blue: now.blue === name,
  });
  const say = (sentence: string) =>
    place
      ? fill(sentence, {
          block: movingBlock,
          country: words.countries[place.country],
          ...words.said[place.city],
        })
      : sentence;
  return {
    step: now.step,
    published,
    moving: movingLook(published, place?.country),
    legend: published && place ? legendWith(place.country) : legend,
    places: { chosen: place?.city, press: now.places },
    file: {
      says: say(words.step2[now.file]),
      version: published
        ? publicFile.nextVersion
        : place
          ? `${publicFile.version} → ${publicFile.nextVersion}`
          : publicFile.version,
      lines: fileLines(published, place?.entry),
    },
    publish: button("publish"),
    shop: {
      says: say(words.step3[now.shop]),
      ...(now.shop === "read" && place ? place.shop : shopBefore),
    },
    skip: button("skip"),
    /** What is read out. Skipping has nothing to say yet, starting over is silent. */
    spoken:
      state.phase === "waiting"
        ? undefined
        : state.phase === "idle"
          ? ""
          : say(words.spoken[state.phase]),
  };
}

const placeOf = (city: City) => places.find((place) => place.city === city)!;

/** Puts what each `{name}` stands for into a sentence. */
const fill = (sentence: string, names: Record<string, string>) =>
  sentence.replace(/\{(\w+)\}/g, (brace, name: string) => names[name] ?? brace);

/** A country the legend does not name is counted, and drawn, as Other. */
const inLegend = (country: Country) =>
  legend.find((entry) => entry.country === country) ??
  legend.find((entry) => entry.country === "other")!;

function movingLook(published: boolean, country?: Country): Moving {
  if (!country) return "asked";
  return published ? inLegend(country).tone : "changing";
}

/** The counts once the block, until then one of Other's, is somewhere else. */
function legendWith(country: Country): typeof legend {
  const to = inLegend(country);
  return legend.map((entry) => {
    const from = entry.country === "other" ? 1 : 0;
    return { ...entry, blocks: entry.blocks - from + (entry === to ? 1 : 0) };
  });
}

/** Always as many lines: while the old and the new one are both there, the last one waits. */
function fileLines(published: boolean, entry?: string): FileLine[] {
  const lines = publicFile.lines.flatMap((text): FileLine[] => {
    if (!text.startsWith(`${movingBlock},`)) return [{ text }];
    if (!entry) return [{ text, sign: "›", moving: true }];
    const changed = { text: `${movingBlock},${entry},`, moving: true } as const;
    return published
      ? [changed]
      : [
          { text, sign: "−" },
          { ...changed, sign: "+" },
        ];
  });
  return lines.slice(0, publicFile.lines.length);
}
