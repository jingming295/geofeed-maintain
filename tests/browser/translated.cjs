/* eslint-disable @typescript-eslint/no-require-imports -- the scripts here load Playwright with require(). */
/*
 * Playwright whose pages the browser has translated (ticket 16, DESIGN.md
 * "Components · Changing words"). The other scripts here take Playwright from
 * PLAYWRIGHT_MODULE, so each of them runs on translated pages as it is:
 *
 *   PLAYWRIGHT_MODULE=$PWD/tests/browser/translated.cjs \
 *     REAL_PLAYWRIGHT_MODULE=<Playwright> npx tsx tests/browser/strip-order.ts
 *
 * A browser that translates a page puts texts of its own in place of the page's,
 * while React goes on holding the old ones. The same happens here, now and for
 * whatever the page writes later, but the words stay as they are, so that a
 * script still finds what it looks for:
 *
 * - Chromium, as Google's own script does it (read and measured on 2026-12-25).
 *   Two <font> elements stand in for each text. A change is noticed after a
 *   tenth of a second and answered later still, with the words as they were
 *   then: a text that has changed again in between gets its first words back.
 *   The script does not look again into an element whose own `aria-label` or
 *   `title` it has translated, nor, in its second way of writing, into a
 *   paragraph it has put together from several texts; it drops every change
 *   that comes with one in an element with "translate" in its class; and it does
 *   not see a change that lies wholly in a box that is clipped away. The words of
 *   an attribute it translates when their element comes, if a text comes with it
 *   or after it, and never again.
 * - Firefox: neighbouring texts of an element become one, the others are gone.
 * - WebKit: a new text for every old one.
 *
 * TRANSLATED=at-once answers at once, which catches a text between two quick
 * changes that the default lets pass, and the other way round.
 *
 * Whatever the script itself finds, the run fails at its end when React wrote to
 * a text that was gone, when only a part of a sentence was drawn anew (another
 * language may have put its words in another order), and when words a reader
 * meets stayed in the old language or came back.
 */

/** Runs in the page, before anything of its own; it can use nothing from here. */
function translatePage({ engine, atOnce }) {
  if (window !== window.top) return;
  // How long a change waits to be noticed, and then for its answer; and how long
  // nothing has to happen before the page counts as at rest.
  const NOTICED = 100;
  const ANSWERED = 200;
  const AT_REST = 700;
  const untouched =
    "script, style, noscript, textarea, option, title, svg, code";
  const named = "[aria-label], [title], [alt], [placeholder]";
  const nameAttributes = named.match(/[\w-]+/g);

  /** Texts the browser has put in, or been through. */
  const translated = new WeakSet();
  /** Texts of the page that are gone, though React may still hold them. */
  const gone = new WeakSet();
  /** The sentence a text is a piece of. */
  const sentences = new WeakMap();
  /** Elements the browser does not look into again, and why; first those it has translated a name of. */
  const nameDone = new WeakMap();
  const finished = new WeakMap();
  /** Elements whose attributes it is through with, and those written to one since. */
  const attributesDone = new WeakSet();
  const rewritten = new Map();
  /** Texts it has not taken up, and why. */
  const passedOver = new WeakMap();
  /** Texts from the server that React has not taken over yet. */
  const fromServer = new Set();
  let noticed = new Set();
  let noticing = 0;
  let unanswered = 0;
  let resting = 0;
  /** For a script that asks: how many texts the browser has put in here, and whether everything since the last change is done. */
  const translation = { texts: 0, atRest: false };
  window.__translation = translation;

  const tell = (what) => void window.__translated(what).catch(() => {});
  const quote = (words) => {
    const short = words.trim().replace(/\s+/g, " ");
    return `“${short.length > 70 ? `${short.slice(0, 69)}…` : short}”`;
  };
  const where = (node) => {
    const path = [];
    for (
      let at = node.parentElement;
      at && at !== document.body && path.length < 4;
      at = at.parentElement
    )
      if (at.nodeName !== "FONT")
        path.unshift(
          at.nodeName.toLowerCase() +
            (at.role ? `[${at.role}]` : "") +
            (at.dataset.slot ? `(${at.dataset.slot})` : ""),
        );
    return path.join(" > ");
  };

  const textsIn = (node) => {
    const found = [];
    if (node.nodeType === Node.TEXT_NODE) found.push(node);
    else {
      const walk = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
      while (walk.nextNode()) found.push(walk.currentNode);
    }
    return found.filter(
      (text) => text.data.trim() && !text.parentElement?.closest(untouched),
    );
  };

  // React marks what it holds. A string that is an element's only child has no
  // mark of its own: it is held through the element.
  const markOf = (node) =>
    node[Object.keys(node).find((name) => name.startsWith("__reactFiber$"))];
  // A page from the server has the marks before React is through with it, and a
  // text that goes meanwhile makes React draw all of it again. Its own function
  // `getNearestMountedFiber` tells by these two flags what is not on the page
  // yet: 2, to be put there, and 4096, to be taken over.
  const isMounted = (mark) => {
    if (!mark) return false;
    for (; mark && !mark.alternate; mark = mark.return)
      if (mark.flags & (2 | 4096)) return false;
    return true;
  };
  const isReacts = (text) =>
    // UI SDK writes what it says by itself, and React knows nothing of it.
    text.parentElement?.matches("[data-ui-sdk-announcer]") ||
    isMounted(
      markOf(text) ??
        (text.parentNode?.childNodes.length === 1
          ? markOf(text.parentNode)
          : undefined),
    );

  const inLine = (element) =>
    /^(inline|contents)$/.test(getComputedStyle(element).display);
  const blockOf = (text) => {
    let at = text.parentElement;
    while (at && at !== document.body && inLine(at)) at = at.parentElement;
    return at;
  };
  /** The texts of a block, sentence by sentence: whatever is no part of a line cuts. */
  const sentencesIn = (block) => {
    const all = [[]];
    const row = /flex|grid/.test(getComputedStyle(block).display);
    const go = (element) => {
      for (const child of element.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) {
          if (child.data.trim()) all.at(-1).push(child);
        } else if (child.nodeType === Node.ELEMENT_NODE) {
          if (child.matches(untouched)) continue;
          if (inLine(child)) go(child);
          else all.push([]);
        }
        if (row && element === block) all.push([]);
      }
    };
    go(block);
    return all;
  };
  const sentenceOf = (text, block) =>
    sentencesIn(block).find((each) => each.includes(text)) ?? [text];

  /** Remembers which texts make up one sentence, for when one of them leaves. */
  const remember = (texts) => {
    for (const text of texts) {
      const block = text.isConnected && blockOf(text);
      if (!block || sentences.get(text)?.block === block) continue;
      const pieces = new Set(sentenceOf(text, block));
      if (pieces.size > 1)
        for (const piece of pieces) sentences.set(piece, { block, pieces });
    }
  };

  /** Tells of every sentence that was changed, but not as a whole. */
  const lookForParts = (fresh, added, removed) => {
    const told = new Set();
    /** The outermost element that came with this text, or nothing. */
    const cameWith = (text) => {
      let found = null;
      for (let at = text; at; at = at.parentNode) if (added.has(at)) found = at;
      return found;
    };
    for (const text of fresh) {
      const block = blockOf(text);
      if (!block || told.has(block) || cameWith(text)?.contains(block))
        continue;
      const pieces = sentenceOf(text, block);
      if (pieces.length < 2) continue;
      const came = pieces.map(cameWith);
      if (
        came.every((each) => each && each === came[0]) ||
        came.every((each) => each?.parentNode === block)
      )
        continue;
      told.add(block);
      tell(
        `only ${quote(text.data)} was written anew in the sentence ${quote(pieces.map((each) => each.data).join(""))} (${where(text)}): put the whole sentence in <Words>`,
      );
    }
    for (const node of removed)
      for (const text of textsIn(node)) {
        const sentence = sentences.get(text);
        if (!sentence?.block.isConnected || told.has(sentence.block)) continue;
        const stay = [...sentence.pieces].filter(
          (each) => each.isConnected && !fresh.has(each),
        );
        if (stay.length === 0) continue;
        told.add(sentence.block);
        tell(
          `${quote(text.data)} left a sentence of which ${quote(stay.map((each) => each.data).join(""))} stays (${where(stay[0])}): put the whole sentence in <Words>`,
        );
      }
  };

  const clipped = (text) => {
    for (let at = text.parentElement; at; at = at.parentElement) {
      const { clip, clipPath } = getComputedStyle(at);
      if (clipPath !== "none" || clip !== "auto") return true;
    }
    return false;
  };

  /** Puts the browser's own words where these texts are, each engine's way. */
  const write = (answers) => {
    const written = [];
    const swap = (text, own, words) => {
      const sentence = sentences.get(text);
      text.replaceWith(own);
      gone.add(text);
      observer.observe(text, { characterData: true });
      translated.add(words);
      sentence?.pieces.delete(text);
      sentence?.pieces.add(words);
      if (sentence) sentences.set(words, sentence);
      written.push(words);
    };
    for (const [text, words] of answers) {
      passedOver.delete(text);
      if (!text.isConnected || translated.has(text)) continue;
      if (engine === "chromium") {
        if (text.data !== words)
          tell(
            `${quote(words)} came back over ${quote(text.data)} (${where(text)}): words that change twice in a row belong in <Words>`,
          );
        const own = document.createTextNode(words);
        const [outer, inner] = [0, 0].map(() => {
          const font = document.createElement("font");
          font.dir = "auto";
          font.style.verticalAlign = "inherit";
          return font;
        });
        inner.append(own);
        outer.append(inner);
        swap(text, outer, own);
      } else if (text.data === words) {
        if (engine === "webkit") {
          const own = document.createTextNode(words);
          swap(text, own, own);
          continue;
        }
        let first = null;
        for (const node of [...text.parentNode.childNodes]) {
          // Not a break between two texts: React's own marks are comments.
          if (node.nodeType === Node.COMMENT_NODE) continue;
          if (node.nodeType !== Node.TEXT_NODE) first = null;
          else if (first) {
            first.data += node.data;
            node.remove();
            gone.add(node);
            sentences.get(node)?.pieces.delete(node);
            observer.observe(node, { characterData: true });
          } else {
            first = node;
            translated.add(node);
            written.push(node);
          }
        }
      }
    }
    if (engine === "chromium") finish(written);
    observer.takeRecords(); // what was just done here
    translation.texts += written.length;
    tell(written.length);
  };

  /** What Google's script does not look into again after these texts. */
  const finish = (written) => {
    for (const element of document.querySelectorAll("*"))
      attributesDone.add(element);
    for (const element of document.querySelectorAll(named))
      if (markOf(element) && !nameDone.has(element)) {
        const name = named
          .split(", ")
          .find((each) => element.matches(each))
          .slice(1, -1);
        nameDone.set(
          element,
          `the ${element.nodeName.toLowerCase()} around it has an \`${name}\` (${quote(element.getAttribute(name))}), and the browser looks into such an element only once: name it with <Name> and \`aria-labelledby\`, or draw it anew with a \`key\``,
        );
      }
    for (const text of written) {
      const block = text.isConnected && blockOf(text);
      if (!block) continue;
      const pieces = sentenceOf(text, block);
      if (pieces.length < 2) continue;
      const why = `the browser has put the sentence there together from several texts, and does not look into it again: <Words> has to be the ${block.nodeName.toLowerCase()} itself, or a box of its own`;
      const others = sentencesIn(block).some(
        (each) => each.length > 0 && !each.includes(text),
      );
      if (!others && ![...block.children].some((each) => !inLine(each)))
        finished.set(block, why);
      else
        for (const piece of pieces) {
          let at = piece;
          while (at.parentNode !== block) at = at.parentNode;
          if (at !== piece) finished.set(at, why);
        }
    }
  };

  const collect = () => {
    noticing = 0;
    const texts = [...noticed].filter((text) => text.isConnected);
    noticed = new Set();
    if (texts.length === 0) return;
    if (engine === "chromium" && texts.every(clipped)) {
      for (const text of texts)
        passedOver.set(
          text,
          "it is in a box that is clipped away (`sr-only`), where the browser does not see new words: use `heard-only`",
        );
      return;
    }
    const answers = texts.map((text) => [text, text.data]);
    if (atOnce) return write(answers);
    unanswered++;
    setTimeout(() => {
      unanswered--;
      write(answers);
    }, ANSWERED);
  };

  const seen = (records) => {
    const added = new Set();
    const removed = [];
    const fresh = new Set();
    let dropped = false;
    for (const record of records) {
      const { type, target, addedNodes, removedNodes } = record;
      if (type === "attributes") {
        if (attributesDone.has(target))
          rewritten.set(
            target,
            new Set(rewritten.get(target)).add(record.attributeName),
          );
        continue;
      }
      if (type === "characterData") {
        // React's own marks are comments, and it writes to those too.
        if (target.nodeType !== Node.TEXT_NODE) continue;
        if (gone.has(target))
          tell(
            `${quote(target.data)} was written to a text the browser had taken off the page, so the old words stay: give the text an element of its own`,
          );
        else if (
          target.data.trim() &&
          !target.parentElement.closest(untouched)
        ) {
          translated.delete(target);
          fresh.add(target);
        }
        continue;
      }
      for (const node of addedNodes) if (node.isConnected) added.add(node);
      for (const node of removedNodes)
        if (!node.isConnected) removed.push(node);
      dropped ||=
        typeof target.className === "string" &&
        /^goog-|translate/.test(target.className);
    }
    for (const node of added)
      for (const text of textsIn(node))
        if (isReacts(text)) fresh.add(text);
        else fromServer.add(text);
    if (fresh.size || removed.length) {
      lookForParts(fresh, added, removed);
      remember(fresh);
    }
    for (const text of fresh) {
      let inside = null;
      if (engine === "chromium")
        for (let at = text.parentElement; at && !inside; at = at.parentElement)
          // UI SDK's popup has a name for a moment only, too short to be noticed.
          inside =
            finished.get(at) ?? (at.matches(named) ? nameDone.get(at) : null);
      if (inside) {
        passedOver.set(text, inside);
        continue;
      }
      noticed.add(text);
      if (engine === "chromium" && dropped)
        passedOver.set(
          text,
          'it changed together with an element that has "translate" in its class: use a `shift-*` class',
        );
    }
    rest();
    if (noticed.size === 0 || (engine === "chromium" && dropped)) return;
    if (atOnce) collect();
    else noticing ||= setTimeout(collect, NOTICED);
  };

  const rest = () => {
    translation.atRest = false;
    clearTimeout(resting);
    resting = setTimeout(lookForLeftovers, AT_REST);
  };

  const lookForLeftovers = () => {
    // The timers of a tab in the background come late, and out of step.
    if (
      document.readyState === "loading" ||
      noticing ||
      unanswered ||
      [...fromServer].some(isReacts)
    )
      return rest();
    for (const text of textsIn(document.body))
      if (
        !translated.has(text) &&
        !fromServer.has(text) &&
        /\p{L}/u.test(text.data) &&
        text.parentElement.checkVisibility()
      )
        tell(
          `${quote(text.data)} stays in the old language (${where(text)}): ${passedOver.get(text) ?? "the browser has not seen it come"}`,
        );
    const staysNamed = (element, names, why) => {
      if (!element.checkVisibility()) return;
      for (const name of names) {
        const words = element.getAttribute(name) ?? "";
        if (/\p{L}/u.test(words))
          tell(
            `${quote(words)} stays in the old language (the \`${name}\` of ${where({ parentElement: element })}): ${why}`,
          );
      }
    };
    for (const [element, names] of rewritten)
      if (!element.isConnected) rewritten.delete(element);
      else
        staysNamed(
          element,
          names,
          "the browser translates an attribute only when its element comes: use <IconButton>, name it with <Name> and `aria-labelledby`, or draw it anew with a `key`",
        );
    if (engine === "chromium")
      for (const element of document.querySelectorAll(named))
        if (isMounted(markOf(element)) && !attributesDone.has(element))
          staysNamed(
            element,
            nameAttributes,
            "it came without a text beside it, and the browser translates an attribute only together with a text: use <IconButton>, or put a <Name> with the same words next to it",
          );
    translation.atRest = true;
  };

  // The server's texts go as soon as React has taken them over.
  setInterval(() => {
    for (const text of fromServer)
      if (!text.isConnected) fromServer.delete(text);
    const ready = [...fromServer].filter(isReacts);
    if (ready.length === 0) return;
    for (const text of ready) fromServer.delete(text);
    remember(ready);
    write(ready.map((text) => [text, text.data]));
  }, 30);

  const observer = new MutationObserver(seen);
  observer.observe(document, {
    subtree: true,
    childList: true,
    characterData: true,
    ...(engine === "chromium" ? { attributeFilter: nameAttributes } : {}),
  });
}

const problems = new Set();
let taken = 0;
let summing = false;

/**
 * From now on every page of this context is translated the engine's way. What
 * goes wrong on them is in the set this returns.
 */
async function translate(context, engine) {
  const found = new Set();
  await context.exposeBinding("__translated", ({ page }, told) => {
    if (typeof told === "number") taken += told;
    else {
      const at = new URL(page.url()).pathname.replace(/[0-9a-f-]{36}/g, "…");
      found.add(`${at}: ${told}`);
      problems.add(`${at}: ${told}`);
    }
  });
  const options = { engine, atOnce: process.env.TRANSLATED === "at-once" };
  await context.addInitScript({
    // tsx may have put its own helper around the functions in there.
    content: `{ const __name = (fn) => fn; (${translatePage})(${JSON.stringify(options)}); }`,
  });
  return found;
}

/** The last word on a script that does not look at any of this itself. */
function sumUp() {
  if (taken === 0) problems.add("no text of any page was translated");
  console.log(
    problems.size === 0
      ? `translated: ${taken} texts, every sentence whole and none left behind`
      : `translated: ${taken} texts, and\n${[...problems].map((each) => `NOT OK - ${each}`).join("\n")}`,
  );
  if (problems.size > 0) process.exitCode = 1;
}

/** One of Playwright's three browsers, every context of it translated. */
function translatedBrowser(engine) {
  const type = require(process.env.REAL_PLAYWRIGHT_MODULE ?? "playwright")[
    engine
  ];
  return {
    launch: async (...options) => {
      if (!summing) process.on("exit", sumUp);
      summing = true;
      const browser = await type.launch(...options);
      const newContext = browser.newContext.bind(browser);
      browser.newContext = async (...contextOptions) => {
        const context = await newContext(...contextOptions);
        await translate(context, engine);
        return context;
      };
      return browser;
    },
  };
}

module.exports = {
  translate,
  get chromium() {
    return translatedBrowser("chromium");
  },
  get firefox() {
    return translatedBrowser("firefox");
  },
  get webkit() {
    return translatedBrowser("webkit");
  },
};
