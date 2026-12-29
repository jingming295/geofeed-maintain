import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// The controls a page takes from `src/components/ui/` instead of writing its
// own (DESIGN.md "Components · Shared components"). What stays written by hand
// is none of these, and says why where it stands. A type or a role counts
// wherever its text is written: "radio", {"radio"} or {on ? "radio" : undefined}.
const input = (types) =>
  `JSXOpeningElement[name.name='input']:has(JSXAttribute[name.name='type'] Literal[value=/^(${types})$/])`;
const role = (roles) =>
  `JSXAttribute[name.name='role']:has(Literal[value=/^(${roles})$/])`;
const bare = 'variant="bare" gives it no look but your own classes.';
const handWritten = [
  {
    selector: `JSXOpeningElement[name.name='button'], ${input("button|submit|reset|image")}, ${role("button")}`,
    message: `Use <Button> from "@/components/ui/button"; ${bare}`,
  },
  {
    selector: `${input("checkbox")}, ${role("checkbox")}`,
    message: 'Use <Checkbox> from "@/components/ui/checkbox".',
  },
  {
    selector: `${input("radio")}, ${role("radio|radiogroup|switch")}`,
    message: 'Use <SegmentedControl> from "@/components/ui/segmented-control".',
  },
  {
    selector: `JSXOpeningElement[name.name='input']:not(${input("button|submit|reset|image|checkbox|radio|hidden")})`,
    message: `Use <Input> from "@/components/ui/input"; ${bare}`,
  },
  {
    selector: "JSXOpeningElement[name.name='textarea']",
    message: 'Use <Textarea> from "@/components/ui/textarea".',
  },
];

// Every link wears the app's focus ring (DESIGN.md "Components · Button"): its
// className names the ring, or a look that holds it. A link that passes its props
// on gets its look where it is used.
const bareLink = {
  selector:
    "JSXOpeningElement[name.name=/^(a|Link|IntentLink)$/]:not(:has(> JSXSpreadAttribute)):not(:has(JSXAttribute[name.name='className'] Identifier[name=/(focusRing|ledgerFocus|Link|buttonVariants)$/]))",
  message:
    'Give the link the focus ring: ledgerFocus from "@/components/app/page-header" in its className, or a look that holds it, such as inlineLink there.',
};

// On a page Chrome translates, a change of words in an element with "translate"
// in its class is dropped, and every other change with it (DESIGN.md
// "Components · Changing words").
const translateClass = {
  selector: ["Literal[value=", "TemplateElement[value.raw="]
    .map((text) => `${text}/translate-|\\[\\S*translate/]`)
    .join(", "),
  message:
    'Use shift-* from "src/app/globals.css", or add one there: Chrome leaves new words untranslated in an element with "translate" in its class.',
};

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ["src/**/*.{ts,tsx}"],
    rules: { "no-restricted-syntax": ["error", translateClass] },
  },
  {
    files: ["src/**/*.tsx"],
    ignores: ["src/components/ui/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        ...handWritten,
        bareLink,
        translateClass,
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Local-only developer/verification helpers (git-ignored).
    ".agent/**",
  ]),
]);

export default eslintConfig;
