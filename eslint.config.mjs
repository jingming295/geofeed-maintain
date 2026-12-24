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

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  {
    files: ["src/**/*.tsx"],
    ignores: ["src/components/ui/**"],
    rules: { "no-restricted-syntax": ["error", ...handWritten] },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
