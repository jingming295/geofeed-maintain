import assert from "node:assert/strict";
import { join, relative } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/*
 * Ticket 16 (DESIGN.md "Components · Changing words"). On a page the reader's
 * browser has translated, React no longer holds the texts that are on screen: an
 * icon put in front of one, or one taken away, loses the page, and one that is
 * only rewritten keeps its old words. So a text that changes, or beside which
 * something comes and goes, is alone in its element; a sentence in pieces is
 * drawn anew as a whole by `Words`; the shared Button sees to its own words. The
 * words of an attribute are translated when their element comes, and never
 * again, so one that changes needs another element.
 *
 * This reads every file under `src/` together with its types, because nothing
 * but its type says whether `{status}` is a text, and names the file, the line
 * and what to write instead. It cannot see what a browser really does with the
 * page: `tests/browser/translated-pages.ts` presses the buttons. Nor can it
 * tell which texts change twice in a row, except those in a live region.
 */

const root = fileURLToPath(new URL("../../", import.meta.url));

/** What one child of an element comes down to on the page. */
type Piece = {
  at: ts.Node;
  /** It can be a bare text; it can be an element; or either. */
  text: boolean;
  element: boolean;
  /** Always there, and always the same one of the two. */
  sure: boolean;
  /** Never says anything else. */
  fixed: boolean;
  /** Any number of them, side by side. */
  list?: boolean;
  /** A drawing: it says nothing. */
  icon?: boolean;
  /** The elements it can be, by their names. */
  tags: string[];
};

// Its own children are its own affair: it gives texts side by side an element
// that is drawn anew with them (`components/ui/button.tsx`).
const joins = "Button";
// What is in it is drawn anew together. The heading and the description of a
// dialog put it in `Words` themselves (`components/ui/dialog.tsx`).
const sentence = "Words";
const redraws = /^(Words|DialogTitle|DialogDescription)$/;
// The sign-in sentence: its blanks are inputs, and they keep its words apart.
const signInPart = /^Sentence(Words|Group|Input|Password|Submit)$/;
// They would lose the focus if they were drawn anew.
const control =
  /^(button|input|select|textarea|Button|IconButton|Input|Textarea|Checkbox|SelectField|SegmentedControl)$/;

const fragment = /^(React\.)?Fragment$/;
const live = /^(status|alert|log)$/;
const row = /(^|\s)(inline-)?(flex|grid)(\s|$)/;
const box = /(^|\s)(inline-)?(block|flex|grid)(\s|$)/;
/** Elements whose `title` is the browser's own, not a component's heading. */
const titled = /^([a-z]\w*|Button|Link|IntentLink|Input|Textarea)$/;
/** Attributes with words for a reader. */
const worded = /^(aria-label|title|placeholder)$/;
// Props that say nothing: the look, the way there, and what a press does.
const wordless = /^(className|style|id|href|key|ref|on[A-Z]\w*)$/;

function read(samples: Map<string, string>) {
  const { fileNames, options } = ts.parseJsonConfigFileContent(
    ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile).config,
    ts.sys,
    root,
  );
  const settings = { ...options, noEmit: true, incremental: false };
  const host = ts.createCompilerHost(settings, true);
  const { getSourceFile, fileExists, readFile } = host;
  host.fileExists = (name) => samples.has(name) || fileExists(name);
  host.readFile = (name) => samples.get(name) ?? readFile(name);
  host.getSourceFile = (name, language, ...rest) => {
    const sample = samples.get(name);
    return sample === undefined
      ? getSourceFile(name, language, ...rest)
      : ts.createSourceFile(name, sample, language, true, ts.ScriptKind.TSX);
  };
  const ours = fileNames.filter((name) =>
    relative(root, name).startsWith("src"),
  );
  const program = ts.createProgram(
    [...ours, ...samples.keys()],
    settings,
    host,
  );
  const files = program
    .getSourceFiles()
    .filter((file) => ours.includes(file.fileName));
  return { program, files };
}

/** Every mistake in these files, as "file:line what is wrong. What to write". */
function mistakes(program: ts.Program, files: readonly ts.SourceFile[]) {
  const checker = program.getTypeChecker();
  const { TypeFlags: Flag } = ts;
  const found: string[] = [];

  /** What a value of this type can be on the page. */
  function kinds(type: ts.Type, inList = false) {
    const out = { text: false, element: false, nothing: false, list: false };
    for (const each of type.isUnion() ? type.types : [type]) {
      if (
        each.flags &
        (Flag.StringLike | Flag.NumberLike | Flag.BigIntLike | Flag.Any)
      ) {
        if (each.isStringLiteral() && each.value === "") out.nothing = true;
        else out.text = true;
        if (each.flags & Flag.Any) out.element = out.nothing = true;
      } else if (
        each.flags &
        (Flag.Null | Flag.Undefined | Flag.Void | Flag.BooleanLike)
      )
        out.nothing = true;
      else {
        const item = checker.getIndexTypeOfType(each, ts.IndexKind.Number);
        if (item && !inList) {
          const one = kinds(item, true);
          out.text ||= one.text;
          out.element ||= one.element;
          out.list = out.nothing = true;
        } else out.element = true;
      }
    }
    return out;
  }

  const plain = (node: ts.Expression): ts.Expression =>
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
      ? plain(node.expression)
      : node;
  type Tag = ts.JsxOpeningElement | ts.JsxSelfClosingElement;
  const opening = (node: ts.JsxElement | ts.JsxSelfClosingElement): Tag =>
    ts.isJsxElement(node) ? node.openingElement : node;
  const nameOf = (node: ts.JsxElement | ts.JsxSelfClosingElement) =>
    opening(node).tagName.getText();
  const isHost = (name: string) => /^[a-z]/.test(name);
  /** An svg, or a component that takes an svg's props. */
  const isIcon = (tag: Tag) => {
    if (tag.tagName.getText() === "svg") return true;
    const [props] =
      checker
        .getTypeAtLocation(tag.tagName)
        .getCallSignatures()
        .at(0)
        ?.getParameters() ?? [];
    return (
      !!props &&
      checker
        .typeToString(
          checker.getTypeOfSymbolAtLocation(props, tag),
          undefined,
          ts.TypeFormatFlags.NoTruncation,
        )
        .includes("SVGSVGElement")
    );
  };
  const written = (node: ts.Node) => {
    const words = node.getText().trim().replace(/\s+/g, " ");
    const short = words.length > 60 ? `${words.slice(0, 57)}…` : words;
    return /^[<{]/.test(short) || ts.isJsxText(node) ? short : `{${short}}`;
  };

  /** The element this is written in, whatever decides whether it is there. */
  const holderOf = (node: ts.Node): ts.Node => {
    let up = node.parent;
    while (
      ts.isParenthesizedExpression(up) ||
      ts.isConditionalExpression(up) ||
      ts.isBinaryExpression(up) ||
      ts.isJsxExpression(up)
    )
      up = up.parent;
    return up;
  };

  /** Read out by itself when it changes, so what is in it changes in a row. */
  const isLive = (tag: Tag) =>
    tag.attributes.properties.some(
      (each) =>
        ts.isJsxAttribute(each) &&
        (each.name.getText() === "aria-live" ||
          (each.name.getText() === "role" &&
            !!each.initializer &&
            ts.isStringLiteral(each.initializer) &&
            live.test(each.initializer.text))),
    );

  /**
   * It has a name in an attribute, so the browser translates what is in it only
   * once; unless it is drawn anew itself.
   */
  const isNamed = (tag: Tag) => {
    const names = tag.attributes.properties
      .filter(ts.isJsxAttribute)
      .map((each) => each.name.getText());
    return (
      !names.includes("key") &&
      (names.includes("aria-label") ||
        (names.includes("title") && titled.test(tag.tagName.getText())))
    );
  };

  /** Written as one thing or another: in this place, or in a `const` of the file. */
  const isChoice = (node: ts.Expression): boolean => {
    const value = plain(node);
    if (ts.isBinaryExpression(value))
      return /^(&&|\|\||\?\?)$/.test(value.operatorToken.getText());
    if (!ts.isIdentifier(value)) return ts.isConditionalExpression(value);
    const declared = checker.getSymbolAtLocation(value)?.valueDeclaration;
    return (
      !!declared &&
      ts.isVariableDeclaration(declared) &&
      declared.getSourceFile() === node.getSourceFile() &&
      !!declared.initializer &&
      isChoice(declared.initializer)
    );
  };

  /** The class names an element always has, constants of the project included. */
  function classesOf(tag: Tag): string {
    const gather = (node: ts.Expression | undefined, depth = 0): string => {
      if (!node || depth > 4) return "";
      const value = plain(node);
      if (ts.isStringLiteralLike(value)) return value.text;
      if (ts.isTemplateExpression(value))
        return [value.head, ...value.templateSpans.map((span) => span.literal)]
          .map((part) => part.text)
          .join(" ");
      if (ts.isCallExpression(value))
        return value.arguments.map((each) => gather(each, depth)).join(" ");
      if (!ts.isIdentifier(value)) return "";
      let symbol = checker.getSymbolAtLocation(value);
      if (symbol && symbol.flags & ts.SymbolFlags.Alias)
        symbol = checker.getAliasedSymbol(symbol);
      const declared = symbol?.valueDeclaration;
      return declared && ts.isVariableDeclaration(declared)
        ? gather(declared.initializer, depth + 1)
        : "";
    };
    for (const each of tag.attributes.properties)
      if (
        ts.isJsxAttribute(each) &&
        each.name.getText() === "className" &&
        each.initializer
      )
        return gather(
          ts.isJsxExpression(each.initializer)
            ? each.initializer.expression
            : (each.initializer as ts.StringLiteral),
        );
    return "";
  }

  function pieces(child: ts.JsxChild | ts.Expression): Piece[] {
    const text = (fixed: boolean): Piece => ({
      at: child,
      text: true,
      element: false,
      sure: true,
      fixed,
      tags: [],
    });
    if (ts.isJsxText(child))
      return child.containsOnlyTriviaWhiteSpaces ? [] : [text(true)];
    if (ts.isJsxExpression(child))
      return child.expression ? pieces(child.expression) : [];
    const node = plain(child as ts.Expression);
    if (ts.isJsxFragment(node)) return node.children.flatMap(pieces);

    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
      const name = nameOf(node);
      const inside = ts.isJsxElement(node) ? node.children.flatMap(pieces) : [];
      if (fragment.test(name)) return inside;
      const still = inside.every((each) => each.sure && each.fixed);
      const element = {
        at: node,
        text: false,
        element: true,
        icon: isIcon(opening(node)),
        tags: [name],
      };
      if (isHost(name)) return [{ ...element, sure: true, fixed: still }];
      // A component may say anything it is handed.
      const handed = opening(node).attributes.properties.some(
        (each) =>
          !ts.isJsxAttribute(each) ||
          (!wordless.test(each.name.getText()) &&
            each.initializer !== undefined &&
            ts.isJsxExpression(each.initializer) &&
            each.initializer.expression !== undefined &&
            !ts.isLiteralExpression(plain(each.initializer.expression))),
      );
      const drawn = checker
        .getTypeAtLocation(opening(node).tagName)
        .getCallSignatures()
        .at(0)
        ?.getReturnType();
      const kind = drawn ? kinds(drawn) : null;
      return [
        {
          ...element,
          text: !!kind?.text && !kind.element,
          element: !kind || kind.element,
          // A library's component says ReactNode, and always draws something.
          sure: !kind || !kind.nothing || kind.text,
          fixed: still && !handed,
        },
      ];
    }

    const either = ts.isConditionalExpression(node)
      ? [node.whenTrue, node.whenFalse]
      : !ts.isBinaryExpression(node)
        ? null
        : node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
          ? [node.right, null]
          : node.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
              node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
            ? [node.left, node.right]
            : null;
    if (either) {
      const each = either.map((way) => (way ? pieces(way) : []));
      const all = each.flat();
      if (each.some((way) => way.length > 1))
        return all.map((one) => ({ ...one, sure: false, fixed: false }));
      if (all.length === 0) return [];
      const element = all.some((one) => one.element);
      return [
        {
          at: node,
          text: all.some((one) => one.text),
          element,
          sure: !element && each.every(([one]) => one?.sure),
          fixed: false,
          list: all.some((one) => one.list),
          icon: all.every((one) => one.icon),
          tags: all.flatMap((one) => one.tags),
        },
      ];
    }

    if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node))
      return node.text === "" ? [] : [text(true)];
    const type = checker.getTypeAtLocation(node);
    // A constant has the type of its one value.
    if (type.isStringLiteral() || type.isNumberLiteral())
      return type.value === "" ? [] : [text(true)];
    const kind = kinds(type);
    if (!kind.text && !kind.element) return [];
    return [
      {
        at: node,
        text: kind.text,
        element: kind.element,
        sure: !kind.nothing && !(kind.text && kind.element),
        fixed: false,
        list: kind.list,
        tags: [],
      },
    ];
  }

  /** What a component gives back. A layout only hands on its children. */
  function givenBack(component: ts.Node): ts.Expression[] {
    if (ts.isArrowFunction(component) && !ts.isBlock(component.body))
      return [component.body];
    const all: ts.Expression[] = [];
    const look = (node: ts.Node) => {
      if (ts.isFunctionLike(node)) return;
      if (
        ts.isReturnStatement(node) &&
        node.expression &&
        node.expression.getText() !== "children"
      )
        all.push(node.expression);
      ts.forEachChild(node, look);
    };
    ts.forEachChild(component, look);
    return all;
  }

  const isBlank = ({ at }: Piece) => {
    const node = ts.isJsxExpression(at) ? at.expression : at;
    return (
      !!node &&
      (ts.isJsxText(node) || ts.isStringLiteralLike(node)) &&
      !node.text.trim()
    );
  };

  for (const file of files) {
    const report = (at: ts.Node, wrong: string, write: string) => {
      const { line } = file.getLineAndCharacterOfPosition(at.getStart());
      const path = relative(root, file.fileName).replaceAll("\\", "/");
      found.push(`${path}:${line + 1} ${wrong}. ${write}`);
    };

    /** `loose`: a fragment on its way to a place not known here. */
    const judge = (
      node: ts.JsxElement | ts.JsxFragment,
      { loose, inButton = false }: { loose: boolean; inButton?: boolean },
    ) => {
      const inRow =
        ts.isJsxElement(node) && row.test(classesOf(node.openingElement));
      // A blank in a flex row or a grid is not drawn, so it joins no sentence.
      const all = node.children
        .flatMap(pieces)
        .filter((each) => !inRow || !isBlank(each));
      if (!loose && all.length === 1 && !(all[0].list && all[0].text)) return;
      if (!all.some((each) => each.text)) return;
      if (inButton) {
        if (all.length > 1)
          report(
            node,
            `the fragment keeps its words from the <${joins}>`,
            "Write the icon and the words as two expressions",
          );
        return;
      }
      if (all.every((each) => each.sure && each.fixed)) return;
      if (
        all.every(
          (each) =>
            isBlank(each) ||
            (each.tags.length > 0 &&
              each.tags.every((tag) => signInPart.test(tag))),
        )
      )
        return;
      const moving =
        all.find((each) => !each.sure) ?? all.find((each) => !each.fixed)!;
      const wrong = `\`${written(moving.at)}\` ${
        moving.text && moving.element
          ? "may be a bare text beside other content"
          : moving.sure
            ? "changes beside other words"
            : moving.text
              ? "is a bare text that comes and goes"
              : "comes and goes beside a bare text"
      }`;
      report(
        node,
        wrong,
        moving.text && moving.element
          ? 'Give it the type `Blocks` from "@/components/ui/words", or an element of its own'
          : all.every((each) => !each.element)
            ? "Write the whole as one string: {`…`}"
            : inRow || !moving.sure
              ? "Put the text in an element of its own: <span>…</span>, or a sentence as a whole in <Words>"
              : 'Put the whole sentence in <Words> from "@/components/ui/words"',
      );
    };

    /** What `Words` cannot see, or what would lose the focus in it. */
    const lookInside = (node: ts.Node) => {
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node)) {
        const name = nameOf(node);
        if (control.test(name))
          report(
            node,
            `<${name}> in <Words> loses the focus when the sentence changes`,
            "Put it beside the <Words>",
          );
        if (!isHost(name))
          for (const each of opening(node).attributes.properties) {
            if (!ts.isJsxAttribute(each) || !each.initializer) continue;
            const prop = each.name.getText();
            if (wordless.test(prop) || !ts.isJsxExpression(each.initializer))
              continue;
            const value = each.initializer.expression;
            if (!value || !kinds(checker.getTypeAtLocation(value)).element)
              continue;
            report(
              each,
              `<Words> does not see a change of \`${prop}\``,
              "Hand the component plain texts and numbers",
            );
          }
      }
      ts.forEachChild(node, lookInside);
    };

    const visit = (
      node: ts.Node,
      /** Inside `Words`, where everything is drawn anew together. */
      together: boolean,
      /** Inside a function: what a module writes once never changes. */
      called: boolean,
      /** Inside a live region. */
      heard: boolean,
      /** Inside an element with an `aria-label` or a `title`. */
      named: boolean,
    ) => {
      if (ts.isFunctionLike(node) && !ts.isTypeNode(node)) {
        called = true;
        const name =
          node.name?.getText() ??
          (ts.isVariableDeclaration(node.parent)
            ? node.parent.name.getText()
            : "");
        if (
          /^[A-Z]/.test(name) &&
          givenBack(node).some(
            (each) => kinds(checker.getTypeAtLocation(each)).text,
          )
        )
          report(
            node,
            `<${name}> can be a bare text`,
            "Return an element: <span>…</span> or <Words>…</Words>",
          );
      }
      if (called && !together) {
        if (ts.isJsxElement(node)) {
          const name = nameOf(node);
          if (fragment.test(name)) judge(node, { loose: true });
          else if (name !== joins && !redraws.test(name) && name !== "body") {
            judge(node, { loose: false });
            const [only, ...more] = node.children.flatMap(pieces);
            if (
              (heard || isLive(node.openingElement)) &&
              only?.text &&
              !only.fixed &&
              !only.list &&
              more.length === 0
            )
              report(
                only.at,
                `\`${written(only.at)}\` may change twice in a row in a live region`,
                "Put it in <Words>, inside the element that stays",
              );
          }
        } else if (ts.isJsxFragment(node)) {
          const holder = holderOf(node);
          const inButton = ts.isJsxElement(holder) && nameOf(holder) === joins;
          // Inside an element its children are judged with that element's.
          if (
            inButton ||
            !(ts.isJsxElement(holder) || ts.isJsxFragment(holder))
          )
            judge(node, { loose: true, inButton });
        }
      }
      if (
        called &&
        ts.isJsxAttribute(node) &&
        worded.test(node.name.getText()) &&
        node.initializer &&
        ts.isJsxExpression(node.initializer) &&
        node.initializer.expression &&
        isChoice(node.initializer.expression)
      ) {
        const tag = node.parent.parent;
        if (
          titled.test(tag.tagName.getText()) &&
          !tag.attributes.properties.some(
            (each) => ts.isJsxAttribute(each) && each.name.getText() === "key",
          )
        )
          report(
            node,
            `\`${node.name.getText()}\` changes on an element that stays`,
            "Use <IconButton> with a `name` and a `hint`, or draw the element anew with a `key`",
          );
      }
      if (called && !together && named) {
        const value =
          ts.isJsxExpression(node) &&
          !ts.isJsxAttribute(node.parent) &&
          node.expression
            ? plain(node.expression)
            : null;
        if (
          (ts.isJsxElement(node) && redraws.test(nameOf(node))) ||
          (value &&
            (ts.isConditionalExpression(value) ||
              ts.isBinaryExpression(value)) &&
            pieces(value).some((each) => each.text && !each.fixed))
        )
          report(
            node,
            `\`${written(node)}\` changes inside an element with an \`aria-label\` or a \`title\``,
            "Name that element with <Name> and `aria-labelledby`, or draw it anew with a `key`",
          );
      }
      if (ts.isJsxElement(node) && redraws.test(nameOf(node))) {
        if (!together) {
          for (const child of node.children) lookInside(child);
          const holder = holderOf(node);
          const inside = node.children.flatMap(pieces);
          // One text with no words beside it is no sentence in pieces.
          const single =
            inside.length === 1 &&
            !inside[0].element &&
            !inside[0].list &&
            ts.isJsxElement(holder) &&
            holder.children.flatMap(pieces).filter((each) => !each.icon)
              .length === 1;
          if (
            nameOf(node) === sentence &&
            !single &&
            ts.isJsxElement(holder) &&
            isHost(nameOf(holder)) &&
            !row.test(classesOf(holder.openingElement)) &&
            !box.test(classesOf(node.openingElement)) &&
            !node.openingElement.attributes.properties.some(
              (each) => ts.isJsxAttribute(each) && each.name.getText() === "as",
            )
          )
            report(
              node,
              `<Words> is no box of its own in <${nameOf(holder)}>`,
              `Make it the block itself, <Words as="${nameOf(holder)}">, or give it \`block\` or \`cellWords\``,
            );
        }
        together = true;
      }
      if (ts.isJsxElement(node)) {
        heard ||= isLive(node.openingElement);
        named ||= isNamed(node.openingElement);
      }
      ts.forEachChild(node, (child) =>
        visit(child, together, called, heard, named),
      );
    };
    visit(file, false, false, false, false);
  }
  return found;
}

const words = 'import { Words } from "@/components/ui/words";\n';
const button = 'import { Button } from "@/components/ui/button";\n';
const spinner = 'import { Spinner } from "@/components/ui/spinner";\n';
const nodes = 'import type { ReactNode } from "react";\n';

/** Each mistake as it is written, what the message says, and what is right. */
const samples: {
  name: string;
  wrong: string;
  says: RegExp;
  right: string[];
}[] = [
  {
    name: "an icon that comes and goes beside a bare text",
    wrong: `${spinner}export const Line = ({ busy }: { busy: boolean }) => (
  <p>
    {busy ? <Spinner /> : null}
    Loading
  </p>
);`,
    says: /:3 `\{busy \? <Spinner \/> : null\}` comes and goes beside a bare text\. Put the text in an element of its own: <span>/,
    right: [
      `${spinner}export const Line = ({ busy }: { busy: boolean }) => (
  <p>{busy ? <Spinner /> : null}<span>Loading</span></p>
);`,
      `${spinner}export const Line = () => <p><Spinner /> Loading…</p>;`,
    ],
  },
  {
    name: "a bare text that comes and goes",
    wrong: `export const Line = ({ city }: { city: string | null }) => (
  <p>
    {city ? \`\${city}, \` : null}
    <b>Germany</b>
  </p>
);`,
    says: /:2 `\{city \? .+ : null\}` is a bare text that comes and goes\. Put the text in an element of its own/,
    right: [
      `${words}export const Line = ({ city }: { city: string | null }) => (
  <Words as="p">{city ? \`\${city}, \` : null}<b>Germany</b></Words>
);`,
      `export const Line = ({ city }: { city: string | null }) => (
  <p>{city ? <span>{city}</span> : null}<b>Germany</b></p>
);`,
    ],
  },
  {
    name: "one piece of a sentence that changes",
    wrong: `export const Line = ({ left }: { left: number }) => (
  <p>
    <b>{left}</b> of 10 left
  </p>
);`,
    says: /:2 `<b>\{left\}<\/b>` changes beside other words\. Put the whole sentence in <Words>/,
    right: [
      `${words}export const Line = ({ left }: { left: number }) => (
  <Words as="p"><b>{left}</b> of 10 left</Words>
);`,
      `export const Line = () => <p><b>9</b> of 10 left</p>;`,
    ],
  },
  {
    name: "a sentence put together from texts alone",
    wrong: `export const Line = ({ left }: { left: number }) => (
  <p>{left} of 10 left</p>
);`,
    says: /:2 `\{left\}` changes beside other words\. Write the whole as one string: \{`…`\}/,
    right: [
      "export const Line = ({ left }: { left: number }) => (\n  <p>{`${left} of 10 left`}</p>\n);",
    ],
  },
  {
    name: "a list of bare texts",
    wrong: `export const Line = ({ names }: { names: string[] }) => <p>{names}</p>;`,
    says: /:1 `\{names\}` is a bare text that comes and goes\. Write the whole as one string/,
    right: [
      `export const Line = ({ names }: { names: string[] }) => <p>{names.join(", ")}</p>;`,
    ],
  },
  {
    name: "a fragment handed to a Button",
    wrong: `${button}${spinner}export const Save = ({ busy }: { busy: boolean }) => (
  <Button>
    {busy ? (
      <>
        <Spinner /> Saving…
      </>
    ) : (
      "Save"
    )}
  </Button>
);`,
    says: /:6 the fragment keeps its words from the <Button>\. Write the icon and the words as two expressions/,
    right: [
      `${button}${spinner}export const Save = ({ busy }: { busy: boolean }) => (
  <Button>{busy ? <Spinner /> : null}{busy ? "Saving…" : "Save"}</Button>
);`,
    ],
  },
  {
    name: "a component that is a bare text",
    wrong: `export function Mark({ on }: { on: boolean }) {
  return on ? "retired" : null;
}`,
    says: /:1 <Mark> can be a bare text\. Return an element/,
    right: [
      `export function Mark({ on }: { on: boolean }) {
  return on ? <span>retired</span> : null;
}`,
    ],
  },
  {
    name: "a fragment a component returns",
    wrong: `export function Place({ city }: { city: string }) {
  return (
    <>
      {city}
      <b> retired</b>
    </>
  );
}`,
    says: /:3 `\{city\}` changes beside other words\. Put the whole sentence in <Words>/,
    right: [
      `${words}export function Place({ city }: { city: string }) {
  return <Words className="block">{city}<b> retired</b></Words>;
}`,
    ],
  },
  {
    name: "content of any kind beside other content",
    wrong: `${nodes}export const Card = ({ children }: { children: ReactNode }) => (
  <div>
    {children}
    <hr />
  </div>
);`,
    says: /:3 `\{children\}` may be a bare text beside other content\. Give it the type `Blocks`/,
    right: [
      `import type { Blocks } from "@/components/ui/words";
export const Card = ({ children }: { children: Blocks }) => (
  <div>{children}<hr /></div>
);`,
      `${nodes}export const Card = ({ children }: { children: ReactNode }) => <div>{children}</div>;`,
    ],
  },
  {
    name: "Words that is no box of its own",
    wrong: `${words}export const Line = ({ left }: { left: number }) => (
  <p>
    <Words>{left} of <b>10</b></Words>
  </p>
);`,
    says: /:4 <Words> is no box of its own in <p>\. Make it the block itself, <Words as="p">/,
    right: [
      `${words}export const Line = ({ left }: { left: number }) => (
  <p className="flex gap-1"><i /><Words>{left} of <b>10</b></Words></p>
);`,
      `${words}${spinner}export const Line = ({ left }: { left: number }) => (
  <p>{left ? null : <Spinner />}<Words>{\`\${left} of 10\`}</Words></p>
);`,
      `import { cellWords, Words } from "@/components/ui/words";
export const Cell = ({ left }: { left: number }) => (
  <td><Words className={cellWords}>{left} of <b>10</b></Words></td>
);`,
    ],
  },
  {
    name: "a status line that is only rewritten",
    wrong: `export const Line = ({ status }: { status: string }) => (
  <p role="status">
    {status}
  </p>
);`,
    says: /:3 `\{status\}` may change twice in a row in a live region\. Put it in <Words>/,
    right: [
      `${words}export const Line = ({ status }: { status: string }) => (
  <p role="status"><Words>{status}</Words></p>
);`,
      `export const Line = ({ status }: { status: string }) => <p>{status}</p>;`,
    ],
  },
  {
    name: "words that change inside an element with a name",
    wrong: `${button}export const Codes = ({ copied }: { copied: boolean }) => (
  <div role="group" aria-label="New recovery codes">
    <Button>{copied ? "Copied" : "Copy codes"}</Button>
  </div>
);`,
    says: /:4 `\{copied \? .+\}` changes inside an element with an `aria-label` or a `title`\. Name that element with <Name> and `aria-labelledby`, or draw it anew with a `key`/,
    right: [
      `${button}import { Name } from "@/components/ui/words";
export const Codes = ({ copied }: { copied: boolean }) => (
  <div role="group" aria-labelledby="codes" className="relative">
    <Name id="codes">New recovery codes</Name>
    <Button>{copied ? "Copied" : "Copy codes"}</Button>
  </div>
);`,
      `export const File = ({ name, draft }: { name: string; draft: boolean }) => (
  <li key={name + draft} title={name}>{draft ? "draft" : "published"}</li>
);`,
    ],
  },
  {
    name: "a name that changes on an element that stays",
    wrong: `${button}export const Copy = ({ copied }: { copied: boolean }) => {
  const name = copied ? "Public link copied" : "Copy the public link";
  return (
    <Button aria-label={name}><svg /></Button>
  );
};`,
    says: /:5 `aria-label` changes on an element that stays\. Use <IconButton> with a `name` and a `hint`, or draw the element anew with a `key`/,
    right: [
      `import { IconButton } from "@/components/ui/button";
export const Copy = ({ copied }: { copied: boolean }) => (
  <IconButton name={copied ? "Public link copied" : "Copy the public link"}><svg /></IconButton>
);`,
      `import { Input } from "@/components/ui/input";
export const Password = ({ kept }: { kept: boolean }) => {
  const hint = kept ? "Leave blank to keep it" : "The new password";
  return <Input key={hint} placeholder={hint} />;
};`,
    ],
  },
  {
    name: "a control inside Words",
    wrong: `${words}${button}export const Line = ({ left }: { left: number }) => (
  <Words as="p">
    {left} left <Button>Add</Button>
  </Words>
);`,
    says: /:5 <Button> in <Words> loses the focus when the sentence changes\. Put it beside/,
    right: [
      `${words}${button}export const Line = ({ left }: { left: number }) => (
  <div className="flex"><Words><b>{left}</b> left</Words> <Button>Add</Button></div>
);`,
    ],
  },
  {
    name: "a change that Words cannot see",
    wrong: `${words}const Name = ({ of }: { of: { first: string } }) => <b>{of.first}</b>;
export const Line = ({ of }: { of: { first: string } }) => (
  <Words as="p">Hello, <Name of={of} /></Words>
);`,
    says: /:4 <Words> does not see a change of `of`\. Hand the component plain texts and numbers/,
    right: [
      `${words}const Name = ({ first }: { first: string }) => <b>{first}</b>;
export const Line = ({ of }: { of: { first: string } }) => (
  <Words as="p">Hello, <Name first={of.first} /></Words>
);`,
    ],
  },
];

const sampleAt = (index: number, kind: string) =>
  join(root, "src/components", `sample-${index}-${kind}.tsx`);
const { program, files } = read(
  new Map(
    samples.flatMap(({ wrong, right }, index) => [
      [sampleAt(index, "wrong"), wrong],
      ...right.map(
        (text, n) => [sampleAt(index, `right-${n}`), text] as [string, string],
      ),
    ]) as [string, string][],
  ),
);
const inFile = (name: string) =>
  mistakes(program, [program.getSourceFile(name)!]);

test("no text of the application changes, comes or goes beside others", () => {
  assert.ok(files.length > 200, `only ${files.length} files were read`);
  const all = mistakes(program, files);
  assert.equal(
    all.length,
    0,
    `on a page the browser has translated these lose the page or keep old words (DESIGN.md "Components · Changing words"):\n${all.join("\n")}`,
  );
});

for (const [index, { name, wrong, says, right }] of samples.entries())
  test(`refused, with what to write instead: ${name}`, () => {
    const [first, ...more] = inFile(sampleAt(index, "wrong"));
    assert.match(first ?? "nothing", says, wrong);
    assert.match(first, /^src\/components\/sample-\d+-wrong\.tsx:\d+ /);
    assert.deepEqual(more, []);
    for (const [n, text] of right.entries())
      assert.deepEqual(inFile(sampleAt(index, `right-${n}`)), [], text);
  });
