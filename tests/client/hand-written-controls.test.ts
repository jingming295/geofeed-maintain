import assert from "node:assert/strict";
import test from "node:test";
import { ESLint } from "eslint";

/*
 * The project's own lint rules (`eslint.config.mjs`): a page that writes its own
 * button, input, text box, checkbox or switch is told which shared component to
 * use, and the shared components themselves may write them. A link that would
 * show the browser's own focus box is told to wear the app's ring. No class may
 * have "translate" in its name, not even in the shared components.
 */
const eslint = new ESLint();
const says = async (
  jsx: string,
  filePath = "src/components/app/example.tsx",
) => {
  const [result] = await eslint.lintText(`export const example = ${jsx};\n`, {
    filePath,
  });
  assert.equal(result.fatalErrorCount, 0, jsx);
  return result.messages
    .filter(({ ruleId }) => ruleId === "no-restricted-syntax")
    .map(({ message, severity }) => {
      assert.equal(severity, 2, "an error, so `npm run lint` fails");
      return /^(?:Use <(\w+)> from "@\/components\/ui\/([a-z-]+)"|Give the link the (focus ring): |Use (shift-\*) from "src\/app\/globals\.css")/
        .exec(message)
        ?.slice(1)
        .filter(Boolean)
        .join(" ");
    });
};

const kinds: [component: string, jsx: string[]][] = [
  [
    "Button button",
    [
      '<button type="button">Copy</button>',
      '<button type="submit" disabled />',
      '<input type="submit" value="Save" />',
      '<div role="button" tabIndex={0} />',
      '<div role={1 > 2 ? "button" : undefined} />',
      '<input type={"submit"} />',
    ],
  ],
  [
    "Checkbox checkbox",
    [
      '<input type="checkbox" defaultChecked />',
      '<span role="checkbox" aria-checked="true" tabIndex={0} />',
      '<input type={"checkbox"} />',
    ],
  ],
  [
    "SegmentedControl segmented-control",
    [
      '<input type="radio" name="theme" />',
      '<div role="radiogroup" aria-label="Theme" />',
      '<span role="radio" aria-checked="false" tabIndex={0} />',
      '<span role="switch" aria-checked="false" tabIndex={0} />',
      '<span role={"radio"} tabIndex={0} />',
    ],
  ],
  [
    "Input input",
    [
      "<input />",
      '<input type="email" />',
      '<input type={1 > 2 ? "text" : "password"} />',
    ],
  ],
  ["Textarea textarea", ["<textarea readOnly />"]],
];

for (const [component, written] of kinds)
  test(`a hand-written control is refused in favour of ${component.split(" ")[0]}`, async () => {
    for (const jsx of written) {
      assert.deepEqual(await says(jsx), [component], jsx);
      assert.deepEqual(
        await says(jsx, "src/components/ui/example.tsx"),
        [],
        `${jsx} in components/ui`,
      );
    }
  });

test("a switch written by hand is refused at the group and at each choice", async () => {
  assert.deepEqual(
    await says(
      '<div role="radiogroup"><button type="button" role="radio" aria-checked="true" /></div>',
    ),
    [
      "SegmentedControl segmented-control",
      "Button button",
      "SegmentedControl segmented-control",
    ],
  );
});

test("a link has to name the focus ring, or a look that holds it", async () => {
  for (const jsx of [
    '<a href="/app">Overview</a>',
    '<Link href="/app" className="underline">Overview</Link>',
    '<IntentLink href="/app" className={cn("underline", muted)}>Overview</IntentLink>',
  ])
    assert.deepEqual(await says(jsx), ["focus ring"], jsx);
  for (const jsx of [
    '<a href="/app" className={cn("underline", focusRing)}>Overview</a>',
    '<Link href="/app" className={cn("underline", ledgerFocus)}>Overview</Link>',
    '<Link href="/app" className={inlineLink}>Overview</Link>',
    '<IntentLink href="/app" className={buttonVariants({ size: "sm" })}>Overview</IntentLink>',
    "<Link {...props} prefetch={false} />",
  ])
    assert.deepEqual(await says(jsx), [], jsx);
});

test("a class with translate in its name is refused, in the shared components too", async () => {
  for (const file of [
    "src/components/app/example.tsx",
    "src/components/ui/example.tsx",
  ]) {
    for (const jsx of [
      '<span className="absolute top-1/2 -translate-y-1/2" />',
      '<span className={cn("size-4", 1 > 2 && "sm:translate-x-px")} />',
      '<span className="[translate:0_-50%]" />',
      '<span className="transition-[opacity,translate]" />',
      "<span className={`top-1/2 translate-y-${1}`} />",
    ])
      assert.deepEqual(await says(jsx, file), ["shift-*"], jsx);
    for (const jsx of [
      '<span className="absolute top-1/2 shift-middle" />',
      '<span style={{ transform: "translateX(4px)", translate: "0 1px" }} />',
      "<style>{`@keyframes rise { from { transform: translateY(6px) } }`}</style>",
      '<p title="Your browser can translate this page.">Translate, or not</p>',
    ])
      assert.deepEqual(await says(jsx, file), [], jsx);
  }
  assert.deepEqual(
    await says('"-translate-x-1/2"', "src/components/app/example.ts"),
    ["shift-*"],
  );
});

test("links, the shared components and a form's hidden value pass, on every page", async () => {
  for (const file of [
    "src/app/(en)/(app)/app/page.tsx",
    "src/components/x.tsx",
  ])
    for (const jsx of [
      '<a href="/app" className={focusRing}>Overview</a>',
      '<Button variant="bare" className="size-6">Copy</Button>',
      '<input type="hidden" name="id" value="1" />',
      "<details><summary>Show 3 earlier</summary></details>",
      "<AppShell role={actor.user.role} />",
    ])
      assert.deepEqual(await says(jsx, file), [], jsx);
  assert.deepEqual(
    await says("<button />", "src/app/(en)/(app)/app/page.tsx"),
    ["Button button"],
  );
});

test("local-only .agent/** helper files are ignored by ESLint", async () => {
  assert.equal(
    await eslint.isPathIgnored(".agent/tools/trialaccount/look.cjs"),
    true,
  );
  assert.equal(await eslint.isPathIgnored(".agent/tools/any-script.ts"), true);
  assert.equal(await eslint.isPathIgnored("src/app/(en)/page.tsx"), false);
});
