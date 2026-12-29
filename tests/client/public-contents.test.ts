import assert from "node:assert/strict";
import test from "node:test";
import {
  connectContents,
  smoothFallbackMs,
  type ContentsClickEvent,
  type ContentsMark,
  type ContentsRow,
} from "../../src/components/public/contents";
import {
  letGo,
  look,
  movedTo,
  opened,
  pressed,
  restsAt,
  sectionRead,
  wayTo,
  type Page,
  type Reading,
} from "../../src/components/public/contents-state";

/*
 * Epic 11, ticket 3: which entry of an article's contents is marked, without a
 * browser (EXPERIENCE.md "目录"). The section that is being read is, down to the
 * last one; an entry somebody pressed or opened the page with stays marked until
 * they go on. That the browser scrolls to the right place, and says so in the
 * events this is fed with, is `tests/browser/public-pages.ts`.
 */

/** An article: where its headings are, how long it is, and the window's height. */
type Article = { headings: number[]; length: number; height: number };
const at = ({ headings, length, height }: Article, scrolled: number): Page => ({
  height,
  scrolled,
  end: length - height,
  tops: headings.map((heading) => heading - scrolled),
});
/** Where a link to a heading leaves the page. */
const restOf = (article: Article, entry: number) =>
  Math.max(
    0,
    Math.min(
      article.length - article.height,
      article.headings[entry] - restsAt,
    ),
  );

// Long sections, short ones, and three at the end that never get to the top.
const guide: Article = {
  headings: [600, 1200, 1330, 2400, 2560, 2700],
  length: 3100,
  height: 900,
};
const nowhere = -1;
const read = (article: Article, scrolled: number) =>
  sectionRead(at(article, scrolled));

test("the section being read is the last whose heading is in the top third", () => {
  assert.equal(read(guide, 0), 0, "before the first heading, the first");
  // Its heading is 301px from the top, and then 300.
  assert.equal(read(guide, 1200 - 301), 0);
  assert.equal(read(guide, 1200 - 300), 1);
  assert.equal(read(guide, 1330 - 300), 2);
  // And again on the way back.
  assert.equal(read(guide, 1330 - 301), 1);
});

test("every section gets its turn, one after the other, whatever the window and however short the last ones are", () => {
  for (const height of [320, 620, 720, 900, 1400, 2200])
    for (const headings of [
      guide.headings,
      [600, 640, 680, 720, 760, 800],
      [600, 1000, 2900, 2940, 2980, 3020],
    ]) {
      const article = { headings, length: 3100, height };
      const seen: number[] = [];
      for (let scrolled = 0; scrolled <= 3100 - height; scrolled++) {
        const entry = read(article, scrolled);
        if (entry !== seen.at(-1)) seen.push(entry);
      }
      // In a high window the top third may hold several short ones from the
      // start; from there on none is passed over, and none comes back.
      assert.deepEqual(
        seen,
        [0, 1, 2, 3, 4, 5].slice(seen[0]),
        `${headings.join()} in ${height}px`,
      );
      if (height <= 1400) assert.equal(seen[0], 0);
    }
});

test("a page that cannot be scrolled is at its first section", () => {
  const short = { ...guide, height: 3100 };
  assert.equal(read(short, 0), 0);
  // One pixel less, and the end of the page is its end after all.
  assert.equal(read({ ...guide, height: 3098 }, 2), 5);
});

/** Presses an entry and lets the page glide there, a tenth of the way at a time. */
const glide = (article: Article, from: number, entry: number) => {
  const to = restOf(article, entry);
  let reading: Reading = pressed(at(article, from), entry);
  assert.equal(reading.entry, entry, "marked at once");
  // The browser writes the URL first, and says so.
  reading = movedTo(reading, entry);
  for (let part = 1; part <= 10; part++) {
    const scrolled = Math.round(from + ((to - from) * part) / 10);
    reading = look(reading, at(article, scrolled), entry);
    assert.equal(reading.entry, entry, `${part} tenths of the way`);
  }
  return reading;
};

test("an entry somebody pressed is marked at once, on the whole way there, and stays marked", () => {
  for (const from of [0, 700, 2200])
    guide.headings.forEach((_, entry) => {
      const there = restOf(guide, entry);
      const reading = glide(guide, from, entry);
      // Whatever measures the page again finds it where it was: a resize that
      // changes nothing, a font, the last scroll event.
      const again = look(reading, at(guide, there + 0.4), entry);
      assert.equal(again.entry, entry);
    });
  // Where the line would say something else, so that holding it matters.
  assert.equal(read(guide, restOf(guide, 1)), 2);
  assert.equal(read(guide, restOf(guide, 3)), 5);
  // Pressed again where the page already is.
  const here = restOf(guide, 1);
  const twice = pressed(at(guide, here), 1);
  assert.equal(look(movedTo(twice, 1), at(guide, here), 1).entry, 1);
});

test("it is let go as soon as the reader goes on, announced or not", () => {
  const there = restOf(guide, 1);
  const held = glide(guide, 0, 1);
  // A wheel, a finger or a key: nothing changes until the page moves, and then
  // the page's own place counts, even one pixel on.
  const free = letGo(held);
  assert.equal(free.entry, 1);
  assert.equal(look(free, at(guide, there + 1), 1).entry, 2);
  // Dragging the scroll bar, finding a word in the page, a screen reader: only
  // the scroll itself.
  assert.equal(look(held, at(guide, there + 40), 1).entry, 2);
  assert.equal(look(held, at(guide, 0), 1).entry, 0);
  // On the way, too: it turns back, or goes past.
  const onTheWay = look(pressed(at(guide, 0), 3), at(guide, 900), 3);
  assert.equal(onTheWay.entry, 3);
  assert.equal(look(onTheWay, at(guide, 700), 3).entry, 0);
  // Let go, it does not come back by itself when the reader passes the place.
  const past = look(free, at(guide, there + 300), 1);
  assert.equal(look(past, at(guide, there), 1).entry, 2);
});

test("Back and Forward mark the section in the URL again, or where the page was left", () => {
  const first = glide(guide, 0, 1);
  const second = glide(guide, restOf(guide, 1), 3);
  assert.equal(second.entry, 3);
  // Back to the first press: the browser changes the URL, then the place.
  let reading = movedTo(second, 1);
  reading = look(reading, at(guide, restOf(guide, 1)), 1);
  assert.equal(reading.entry, first.entry);
  // And stays, as after the press, until the reader goes on.
  assert.equal(look(reading, at(guide, restOf(guide, 1)), 1).entry, 1);
  // Back to before any press, where the reader had been in the third section.
  reading = movedTo(reading, nowhere);
  assert.equal(look(reading, at(guide, 1100), nowhere).entry, 2);
  // Back to an entry whose reader had read on before pressing the next one.
  reading = movedTo(second, 1);
  assert.equal(look(reading, at(guide, 1500), 1).entry, 2);
});

test("a page opened with a section is at that section, and one opened without at the first", () => {
  guide.headings.forEach((_, entry) => {
    // The browser may measure before it has gone there.
    let reading = look(opened, at(guide, 0), entry);
    reading = look(reading, at(guide, restOf(guide, entry)), entry);
    assert.equal(reading.entry, entry);
  });
  assert.equal(look(opened, at(guide, 0), nowhere).entry, 0);
  // Reloaded further down, with a section in the URL that is long past.
  assert.equal(look(opened, at(guide, 2200), 0).entry, 5);
});

test("how far it is to a heading ends at the end of the page", () => {
  assert.equal(wayTo(at(guide, 0), 1), 1200 - restsAt);
  assert.equal(wayTo(at(guide, 1200 - restsAt), 1), 0);
  assert.equal(wayTo(at(guide, 1300), 1), 1300 - (1200 - restsAt));
  // The last heading cannot get to its place: the end is as near as it goes.
  assert.equal(wayTo(at(guide, 2200), 5), 0);
  assert.equal(wayTo(at(guide, 2150), 5), 50);
});

test("wayTo and sectionRead clamp upward bounds, rubber-band overscroll, unscrollable pages and missing/empty targets", () => {
  // Heading above restsAt at the top of the page: page cannot scroll negative.
  const highHeading: Article = {
    headings: [10, 600, 1200],
    length: 2500,
    height: 900,
  };
  assert.equal(wayTo(at(highHeading, 0), 0), 0);
  assert.equal(wayTo(at(highHeading, 100), 0), 100);

  // Top rubber-band overscroll (scrolled < 0): clamps `at` to 0 and `through` to 0.
  assert.equal(wayTo(at(highHeading, -25), 0), 0);
  assert.equal(wayTo(at(guide, -20), 1), 1200 - restsAt);
  assert.equal(read(guide, -20), 0);
  // Held first section does not drop during top overscroll.
  const heldTop = look(pressed(at(highHeading, 0), 0), at(highHeading, -25), 0);
  assert.equal(heldTop.entry, 0);
  assert.equal(heldTop.held, 0);

  // Bottom rubber-band overscroll (scrolled > end): clamps `through` to 1 and `at`/`goal` to `end`.
  const overscrolled = at(guide, 2240);
  assert.equal(wayTo(overscrolled, 5), 0);
  assert.equal(sectionRead(overscrolled), 5);
  // Held last section does not prematurely drop on bottom bounce.
  const heldBottom = look(pressed(at(guide, 2200), 5), overscrolled, 5);
  assert.equal(heldBottom.entry, 5);
  assert.equal(heldBottom.held, 0);
  // Clamping `through` to 1 keeps the reading line at `height`, not past the viewport.
  assert.equal(
    sectionRead({
      height: 900,
      scrolled: 2600,
      end: 2200,
      tops: [-500, 950],
    }),
    0,
  );

  // Unscrollable page (`end <= 0`): distance is 0, section is 0.
  assert.equal(wayTo({ height: 900, scrolled: 0, end: 0, tops: [600] }, 0), 0);
  assert.equal(
    wayTo({ height: 900, scrolled: 0, end: -100, tops: [600] }, 0),
    0,
  );
  assert.equal(
    sectionRead({ height: 900, scrolled: 0, end: -100, tops: [600] }),
    0,
  );

  // Missing target (`Infinity`, `NaN`, out-of-range) and empty `tops`.
  assert.equal(
    wayTo({ height: 900, scrolled: 0, end: 2200, tops: [Infinity] }, 0),
    0,
  );
  assert.equal(
    wayTo({ height: 900, scrolled: 0, end: 2200, tops: [Number.NaN] }, 0),
    0,
  );
  assert.equal(wayTo({ height: 900, scrolled: 0, end: 2200, tops: [] }, 0), 0);
  assert.equal(
    sectionRead({ height: 900, scrolled: 0, end: 2200, tops: [] }),
    0,
  );
  assert.deepEqual(
    look(opened, { height: 900, scrolled: 0, end: 2200, tops: [] }, -1),
    { entry: 0, fresh: true },
  );
});

test("pressed and look never lock onto missing or non-finite headings", () => {
  for (const [label, tops, entry] of [
    ["Infinity heading", [100, Infinity, 900], 1],
    ["NaN heading", [100, Number.NaN, 900], 1],
    ["out-of-range heading", [100, 900], 3],
    ["empty tops", [], 0],
  ] as const) {
    const page: Page = { height: 900, scrolled: 0, end: 2200, tops };
    // `wayTo` stays 0, while `pressed` omits `held` so scrollbar drags follow normally.
    assert.equal(wayTo(page, entry), 0, label);
    const afterPress = pressed(page, entry);
    assert.equal(afterPress.held, undefined, label);
    assert.equal("held" in afterPress, false, label);
    assert.deepEqual(afterPress, { entry, fresh: false }, label);

    // Dragging/scrolling after pressing a missing heading falls through to `sectionRead`.
    const scrolledPage: Page = {
      height: 900,
      scrolled: 800,
      end: 2200,
      tops: tops.map((top) => top - 800),
    };
    const expectedSection = sectionRead(scrolledPage);
    assert.deepEqual(
      look(afterPress, scrolledPage, entry),
      { entry: expectedSection, fresh: false },
      `${label}: look after pressed`,
    );

    // A previously held entry whose heading later disappears releases instead of sticking.
    assert.deepEqual(
      look({ entry, held: 0, fresh: false }, scrolledPage, entry),
      { entry: expectedSection, fresh: false },
      `${label}: look with stale held`,
    );

    // Opening on `#<missing>` (`fresh: true`, `named = entry`) does not falsely lock `held: 0`.
    assert.deepEqual(
      look(opened, scrolledPage, entry),
      { entry: expectedSection, fresh: true },
      `${label}: look on fresh open`,
    );
  }
});

/** Deterministic fake DOM harness for `connectContents` without jsdom. */
function makeContentsHarness({
  entries = [{ id: "one" }, { id: "two" }, { id: "three" }] as readonly {
    id: string;
  }[],
  page = {
    height: 900,
    scrolled: 0,
    end: 2200,
    tops: [600, 1200, 2700],
  } as Page,
  reducedMotion = false,
  initialMark = null as ContentsMark | null,
} = {}) {
  const insideTarget = { kind: "inside" };
  const outsideTarget = { kind: "outside" };
  let currentPage = page;
  let currentHash = "";
  let scrollBehavior: "smooth" | null = null;
  const behaviorHistory: ("smooth" | null)[] = [];
  let mark: ContentsMark | null = initialMark;
  let disconnected = false;

  type Listener = {
    type: string;
    fn: (event: unknown) => void;
    capture: boolean;
    aborted: boolean;
  };
  const windowListeners: Listener[] = [];
  const rowClickListeners: Array<Array<(event: ContentsClickEvent) => void>> =
    entries.map(() => []);

  const rows: ContentsRow[] = entries.map((_, index) => ({
    offsetTop: index * 36,
    offsetHeight: 35,
    addEventListener(type, listener, options) {
      if (type !== "click") return;
      rowClickListeners[index].push(listener);
      options?.signal?.addEventListener("abort", () => {
        rowClickListeners[index] = rowClickListeners[index].filter(
          (fn) => fn !== listener,
        );
      });
    },
  }));

  let nextFrameId = 1;
  const frames = new Map<number, () => void>();
  let nextTimeoutId = 1;
  const timeouts = new Map<number, { fn: () => void; ms: number }>();
  let resizeCallback: (() => void) | null = null;

  const cleanup = connectContents({
    entries,
    rows,
    isVisible: () => true,
    containsTarget: (target) => target === insideTarget,
    measure: () => currentPage,
    hash: () => currentHash,
    prefersReducedMotion: () => reducedMotion,
    setScrollBehavior: (value) => {
      scrollBehavior = value;
      behaviorHistory.push(value);
    },
    events: {
      addEventListener(type, fn, options) {
        const record: Listener = {
          type,
          fn,
          capture: Boolean(options?.capture),
          aborted: false,
        };
        windowListeners.push(record);
        options?.signal?.addEventListener("abort", () => {
          record.aborted = true;
        });
      },
    },
    observeRows: (onResize) => {
      resizeCallback = onResize;
      return () => {
        disconnected = true;
        resizeCallback = null;
      };
    },
    requestFrame: (cb) => {
      const id = nextFrameId++;
      frames.set(id, cb);
      return id;
    },
    cancelFrame: (id) => {
      frames.delete(id);
    },
    scheduleTimeout: (cb, ms) => {
      const id = nextTimeoutId++;
      timeouts.set(id, { fn: cb, ms });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    cancelTimeout: (id) => {
      timeouts.delete(id as unknown as number);
    },
    onMark: (update) => {
      mark = update(mark);
    },
  });

  const dispatchWindow = (type: string, event: unknown = {}) => {
    for (const listener of [...windowListeners]) {
      if (!listener.aborted && listener.type === type) listener.fn(event);
    }
  };
  const clickRow = (
    index: number,
    overrides: Partial<ContentsClickEvent> = {},
  ) => {
    let prevented = false;
    const event: ContentsClickEvent = {
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      detail: 1,
      preventDefault: () => {
        prevented = true;
      },
      ...overrides,
    };
    dispatchWindow("click", { target: insideTarget });
    for (const listener of [...(rowClickListeners[index] ?? [])])
      listener(event);
    return prevented;
  };
  const flushNextFrame = () => {
    const first = frames.entries().next();
    if (first.done) return false;
    const [id, fn] = first.value;
    frames.delete(id);
    fn();
    return true;
  };
  const flushTimeouts = () => {
    for (const [id, { fn }] of [...timeouts.entries()]) {
      timeouts.delete(id);
      fn();
    }
  };

  return {
    insideTarget,
    outsideTarget,
    setPage: (next: Page) => {
      currentPage = next;
    },
    setHash: (next: string) => {
      currentHash = next;
    },
    get scrollBehavior() {
      return scrollBehavior;
    },
    get behaviorHistory() {
      return behaviorHistory;
    },
    get mark() {
      return mark;
    },
    get pendingFrames() {
      return frames.size;
    },
    get pendingTimeouts() {
      return [...timeouts.values()].map((t) => t.ms);
    },
    get disconnected() {
      return disconnected;
    },
    triggerResizeObserver: () => resizeCallback?.(),
    dispatchWindow,
    clickRow,
    flushNextFrame,
    flushTimeouts,
    cleanup,
  };
}

test("connectContents handles empty entries safely and clears stale mark without throwing", () => {
  const h = makeContentsHarness({
    entries: [],
    page: { height: 900, scrolled: 0, end: 1000, tops: [] },
    initialMark: { entry: 0, top: 0, height: 35, slides: false },
  });
  assert.doesNotThrow(() => h.dispatchWindow("scroll"));
  assert.equal(h.mark, null);
  assert.doesNotThrow(() => h.dispatchWindow("resize"));
  assert.doesNotThrow(() => h.dispatchWindow("hashchange"));
  assert.equal(h.mark, null);
  h.cleanup();
  assert.equal(h.disconnected, true);
});

test("connectContents clears scroll-behavior on scroll, double-rAF, 150ms timer, popstate, letGo, outside click and unmount", () => {
  // 1. Normal scroll clears smooth immediately and cancels fallback timers.
  {
    const h = makeContentsHarness();
    h.clickRow(1);
    assert.equal(h.scrollBehavior, "smooth");
    assert.equal(h.pendingFrames, 1);
    assert.deepEqual(h.pendingTimeouts, [smoothFallbackMs]);
    h.dispatchWindow("scroll");
    assert.equal(h.scrollBehavior, null);
    assert.equal(h.pendingFrames, 0);
    assert.deepEqual(h.pendingTimeouts, []);
    h.cleanup();
  }

  // 2. No scroll event (e.g. 1.5px subpixel zoom): double-rAF clears smooth on 2nd frame.
  {
    const h = makeContentsHarness({
      page: { height: 900, scrolled: 0, end: 2200, tops: [33.5, 1200, 2700] },
    });
    h.clickRow(0);
    assert.equal(h.scrollBehavior, "smooth");
    assert.equal(h.flushNextFrame(), true);
    assert.equal(
      h.scrollBehavior,
      "smooth",
      "still armed after first rAF so browser can start the glide",
    );
    assert.equal(h.flushNextFrame(), true);
    assert.equal(h.scrollBehavior, null, "cleared on second rAF");
    assert.deepEqual(h.pendingTimeouts, []);
    h.cleanup();
  }

  // 3. No scroll event and rAF paused: 150ms fallback timeout clears smooth and cancels rAF.
  {
    const h = makeContentsHarness();
    h.clickRow(1);
    assert.equal(h.scrollBehavior, "smooth");
    assert.deepEqual(h.pendingTimeouts, [150]);
    h.flushTimeouts();
    assert.equal(h.scrollBehavior, null);
    assert.equal(h.pendingFrames, 0);
    h.cleanup();
  }

  // 4. popstate keeps smooth for the press's own hash change (fired before
  //    scroll starts in browsers), and clears smooth immediately on Back/Forward.
  {
    const h = makeContentsHarness();
    h.clickRow(1);
    assert.equal(h.scrollBehavior, "smooth");
    // Same-document fragment navigation updates the hash and fires popstate.
    h.setHash("#two");
    h.dispatchWindow("popstate");
    assert.equal(
      h.scrollBehavior,
      "smooth",
      "press's own popstate leaves smooth armed so the browser glides",
    );
    // Subsequent Back navigation changes hash away and clears smooth at once.
    h.setHash("");
    h.dispatchWindow("popstate");
    assert.equal(h.scrollBehavior, null);
    assert.equal(h.pendingFrames, 0);
    assert.deepEqual(h.pendingTimeouts, []);
    h.cleanup();
  }
  {
    // Clicking an entry whose hash is already active does not expect its own
    // popstate, so any immediate popstate clears smooth.
    const h = makeContentsHarness();
    h.setHash("#two");
    h.clickRow(1);
    assert.equal(h.scrollBehavior, "smooth");
    h.dispatchWindow("popstate");
    assert.equal(h.scrollBehavior, null);
    assert.equal(h.pendingFrames, 0);
    assert.deepEqual(h.pendingTimeouts, []);
    h.cleanup();
  }

  // 5. letGo triggers (wheel, touchmove, moving keydown) clear smooth; non-moving keys do not.
  for (const [type, event] of [
    ["wheel", {}],
    ["touchmove", {}],
    ["keydown", { key: "ArrowDown" }],
    ["keydown", { key: "PageDown" }],
    ["keydown", { key: "Home" }],
    ["keydown", { key: "End" }],
    ["keydown", { key: "Tab" }],
    ["keydown", { key: " " }],
  ] as const) {
    const h = makeContentsHarness();
    h.clickRow(1);
    assert.equal(h.scrollBehavior, "smooth");
    h.dispatchWindow("keydown", { key: "Shift" });
    h.dispatchWindow("keydown", { key: "Enter" });
    assert.equal(
      h.scrollBehavior,
      "smooth",
      `non-moving keys keep smooth armed before ${type}`,
    );
    h.dispatchWindow(type, event);
    assert.equal(h.scrollBehavior, null, `${type} clears smooth`);
    assert.equal(h.pendingFrames, 0);
    assert.deepEqual(h.pendingTimeouts, []);
    h.cleanup();
  }

  // 6. Non-TOC capture click (in-page anchor outside list) clears smooth immediately.
  {
    const h = makeContentsHarness();
    h.clickRow(1);
    assert.equal(h.scrollBehavior, "smooth");
    h.dispatchWindow("click", { target: h.outsideTarget });
    assert.equal(h.scrollBehavior, null);
    assert.equal(h.pendingFrames, 0);
    assert.deepEqual(h.pendingTimeouts, []);
    h.cleanup();
  }

  // 7. Unmount clears smooth, cancels timers and aborts listeners.
  {
    const h = makeContentsHarness();
    h.clickRow(1);
    assert.equal(h.scrollBehavior, "smooth");
    h.cleanup();
    assert.equal(h.scrollBehavior, null);
    assert.equal(h.pendingFrames, 0);
    assert.deepEqual(h.pendingTimeouts, []);
    assert.equal(h.disconnected, true);
    h.clickRow(2);
    assert.equal(h.scrollBehavior, null);
  }
});

test("connectContents skips smooth for reduced motion, missing targets, <1px jumps, and re-arms cleanly on rapid clicks", () => {
  // Reduced motion never sets smooth.
  {
    const h = makeContentsHarness({ reducedMotion: true });
    h.clickRow(1);
    assert.equal(h.scrollBehavior, null);
    assert.deepEqual(h.behaviorHistory, []);
    h.cleanup();
  }

  // Missing target (`Infinity`) never sets smooth.
  {
    const h = makeContentsHarness({
      page: {
        height: 900,
        scrolled: 0,
        end: 2200,
        tops: [600, Infinity, 2700],
      },
    });
    h.clickRow(1);
    assert.equal(h.scrollBehavior, null);
    assert.deepEqual(h.behaviorHistory, []);
    h.cleanup();
  }

  // Sub-1px jump never sets smooth, and clears any previously armed smooth on rapid click.
  {
    const h = makeContentsHarness({
      page: { height: 900, scrolled: 0, end: 2200, tops: [32.4, 1200, 2700] },
    });
    h.clickRow(0);
    assert.equal(h.scrollBehavior, null);
    assert.deepEqual(h.behaviorHistory, []);

    h.clickRow(1);
    assert.equal(h.scrollBehavior, "smooth");
    // Rapid second click on an already-there entry clears smooth and its timers.
    h.clickRow(0);
    assert.equal(h.scrollBehavior, null);
    assert.equal(h.pendingFrames, 0);
    assert.deepEqual(h.pendingTimeouts, []);
    h.cleanup();
  }

  // Rapid second click replaces the first click's fallback timers instead of leaking them.
  {
    const h = makeContentsHarness();
    h.clickRow(1);
    assert.equal(h.flushNextFrame(), true);
    // 2nd click before 2nd rAF of 1st click runs: resets to a fresh double-rAF.
    h.clickRow(2);
    assert.equal(h.scrollBehavior, "smooth");
    assert.equal(h.pendingFrames, 1);
    assert.equal(h.flushNextFrame(), true);
    assert.equal(
      h.scrollBehavior,
      "smooth",
      "first click's second rAF was cancelled and did not clear second click",
    );
    assert.equal(h.flushNextFrame(), true);
    assert.equal(h.scrollBehavior, null);
    h.cleanup();
  }
});
