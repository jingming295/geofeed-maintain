import type { ReactNode } from "react";
import { inlineLink } from "@/components/app/page-header";
import { PublicStrip } from "@/components/public/address-strip";
import { DemoBand } from "@/components/public/demo";
import { doors, PublicFrame } from "@/components/public/frame";
import { GuideList } from "@/components/public/guides";
import { RegisterLink } from "@/components/public/register-link";
import { Sheet, SheetLine } from "@/components/public/sheet";
import { TextLink } from "@/components/public/text-link";
import { wide } from "@/components/public/wide";
import { Words, type Blocks } from "@/components/ui/words";
import { announcedBlocks, demoNetwork, registryEntry } from "@/content/demo";
import {
  pageUrl,
  pageVersion,
  type PublicLanguage,
} from "@/content/public-pages";
import type { HomeWords } from "@/content/words";
import { cn } from "@/lib/utils";

/*
 * The landing page (DESIGN.md "公开页 · Public pages"): what goes wrong for the
 * reader's customers, a demonstration of putting it right, the two steps a real
 * network adds, what to expect, the guides, and the way in once more. Drawn
 * whole on the server; every word comes from `src/content/`.
 */
export function HomePage({
  language,
  origin,
  words,
}: {
  language: PublicLanguage;
  origin: string;
  words: HomeWords;
}) {
  const { hero, demo, steps, rows, end } = words;
  const { guides } = doors(language, origin);
  const doorsHere = <Doors language={language} origin={origin} />;
  return (
    <PublicFrame id="home" language={language} origin={origin}>
      {/* The container the English heading takes its size from. */}
      <div className={cn(wide, "@container")}>
        <section className="grid gap-[18px] pb-[34px] pt-[30px] md:gap-6 md:pb-[52px] md:pt-16 lg:grid-cols-[minmax(0,1.28fr)_minmax(0,1fr)] lg:items-center lg:gap-x-16 lg:gap-y-8">
          <h1 className="-ml-[0.03em] self-start text-balance text-[40px] font-medium leading-[1.08] tracking-[-0.042em] md:text-[53px] md:leading-[1.1] lg:text-[min(53px,calc((100cqw-64px)*0.0522))] [&:lang(zh)]:text-[min(44px,11.55vw)] [&:lang(zh)]:leading-[1.22] [&:lang(zh)]:tracking-[-0.02em] md:[&:lang(zh)]:-mt-[7px] md:[&:lang(zh)]:text-[60px] md:[&:lang(zh)]:leading-[1.2]">
            <Phrases text={pageVersion("home", language).heading} />
          </h1>
          <p className="self-start text-pretty text-[17px] leading-[1.62] text-muted-foreground md:pt-[3px] md:text-[18px]">
            {hero.lead}
          </p>
          <div className="max-md:mt-1">{doorsHere}</div>
          <p className="text-pretty text-[14px] leading-[1.5] text-muted-foreground max-md:-mt-1.5">
            {hero.note}
          </p>
        </section>
      </div>
      <DemoBand words={demo} />
      <div className={wide}>
        <p className="text-pretty pt-3.5 text-[14px] leading-[1.55] text-muted-foreground">
          {demo.tip}
        </p>
        <Section id="steps" heading={steps.heading}>
          <ul className="grid gap-x-12 gap-y-[34px] md:grid-cols-2">
            <MoreStep words={steps.first}>
              <DataCard
                head={[
                  <Strong key="as">{demoNetwork}</Strong>,
                  steps.first.count,
                ]}
              >
                {announcedBlocks.map((block) => (
                  <CardLine key={block}>{block}</CardLine>
                ))}
                <CardLine>
                  <span className="text-muted-foreground">
                    {steps.first.rest}
                  </span>
                </CardLine>
              </DataCard>
            </MoreStep>
            <MoreStep
              words={steps.last}
              more={{
                label: steps.last.how,
                href: pageUrl(origin, "register-geofeed", language),
              }}
            >
              <DataCard
                head={[
                  <Strong key="block">{announcedBlocks[2]}</Strong>,
                  steps.last.example,
                ]}
              >
                {registryEntry.map(({ name, value, added }) => (
                  <CardLine key={name} sign={added ? "+" : undefined}>
                    <Words>
                      <span className="inline-block w-[9ch] text-muted-foreground">
                        {name}
                      </span>{" "}
                      {value}
                    </Words>
                  </CardLine>
                ))}
              </DataCard>
            </MoreStep>
          </ul>
        </Section>
        <Section id="expect" heading={rows.heading}>
          <ul>
            {[
              rows.link,
              rows.publish,
              rows.back,
              rows.codes,
              rows.several,
              {
                ...rows.decide,
                more: {
                  label: rows.decide.wait,
                  href: pageUrl(origin, "ip-wrong-country", language, "wait"),
                },
              },
            ].map(({ title, text, more }: Titled) => (
              <li
                key={title}
                className="grid items-baseline gap-x-12 gap-y-1 border-t border-border pb-[17px] pt-4 last:border-b md:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)] md:pb-5 md:pt-[19px]"
              >
                <h3 className="text-[18.5px] font-medium leading-[1.4] tracking-[-0.02em] md:text-[21px] [&:lang(zh)]:tracking-[-0.005em] md:[&:lang(zh)]:text-[20px]">
                  {title}
                </h3>
                <p className="text-pretty text-[16px] leading-[1.6] text-muted-foreground">
                  <TextAndMore text={text} more={more} />
                </p>
              </li>
            ))}
          </ul>
        </Section>
        <Section id="guides" heading={guides.label}>
          <GuideList language={language} origin={origin} />
        </Section>
      </div>
      <section aria-labelledby="start" className="pt-16 md:pt-[104px]">
        <PublicStrip blank />
        <div className={cn(wide, "pb-[50px] pt-[34px] md:pb-20 md:pt-[52px]")}>
          <h2
            id="start"
            className="text-balance text-[38px] font-medium leading-[1.08] tracking-[-0.04em] md:text-[54px] [&:lang(zh)]:leading-[1.2] [&:lang(zh)]:tracking-[-0.02em]"
          >
            <Phrases text={end.heading} />
          </h2>
          <div className="mt-5 md:mt-7">{doorsHere}</div>
          <p className="mt-2.5 max-w-[34em] text-pretty text-[14px] leading-[1.5] text-muted-foreground md:mt-3.5">
            {end.need}
          </p>
        </div>
      </section>
    </PublicFrame>
  );
}

// A heading in Chinese that needs a second line breaks after its comma, so no
// phrase is cut in two; only one longer than the whole line breaks inside. A
// heading without that comma, as every English one is, breaks like any text.
function Phrases({ text }: { text: string }) {
  const phrases = text.split(/(?<=，)/);
  if (phrases.length === 1) return <span>{text}</span>;
  return phrases.map((phrase) => (
    <span key={phrase} className="inline-block">
      {phrase}
    </span>
  ));
}

/** Create account, and beside it Sign in. */
function Doors({
  language,
  origin,
}: {
  language: PublicLanguage;
  origin: string;
}) {
  const { register, signIn } = doors(language, origin);
  return (
    <div className="flex flex-wrap items-center gap-x-[18px] gap-y-2 md:gap-x-[22px] md:gap-y-2.5">
      <RegisterLink {...register} />
      <a
        href={signIn.href}
        className={cn(
          inlineLink,
          "text-[16px] max-md:inline-flex max-md:min-h-11 max-md:items-center",
        )}
      >
        {signIn.label}
      </a>
    </div>
  );
}

function Section({
  id,
  heading,
  children,
}: {
  id: string;
  heading: string;
  children: Blocks;
}) {
  return (
    <section aria-labelledby={id} className="pt-[58px] md:pt-[92px]">
      <h2
        id={id}
        className="mb-[18px] scroll-mt-8 text-balance text-[27px] font-medium leading-[1.2] tracking-[-0.032em] md:mb-7 md:text-[34px] [&:lang(zh)]:tracking-[-0.01em]"
      >
        <Phrases text={heading} />
      </h2>
      {children}
    </section>
  );
}

/** One of the two steps a real network adds: a sentence, and what it looks like. */
function MoreStep({
  words,
  more,
  children,
}: {
  words: Titled & { when: string };
  more?: More;
  children: ReactNode;
}) {
  return (
    <li className="flex flex-col border-t border-border pt-[18px]">
      <p className="text-[15px] leading-[1.5] text-muted-foreground">
        {words.when}
      </p>
      <h3 className="mt-0.5 text-[21px] font-medium leading-[1.35] tracking-[-0.02em] md:text-[23px] [&:lang(zh)]:tracking-[-0.005em]">
        {words.title}
      </h3>
      <p className="mb-5 mt-2 max-w-[31em] text-pretty text-[16px] leading-[1.6] text-muted-foreground">
        <TextAndMore text={words.text} more={more} />
      </p>
      {/* The two sheets end on the same line, however long the sentences are. */}
      <div className="mt-auto">{children}</div>
    </li>
  );
}

type More = { label: string; href: string };
type Titled = { title: string; text: string; more?: More };

/** A text, and the link to more about it; in Chinese no space comes between. */
function TextAndMore({ text, more }: { text: string; more?: More }) {
  if (!more) return <span>{text}</span>;
  return (
    <>
      <span>{/。$/.test(text) ? text : `${text} `}</span>
      <TextLink href={more.href}>{more.label}</TextLink>
    </>
  );
}

const Strong = ({ children }: { children: string }) => (
  <b className="font-medium text-foreground">{children}</b>
);

function DataCard({
  head,
  children,
}: {
  head: [ReactNode, ReactNode];
  children: ReactNode;
}) {
  return (
    <Sheet
      head={head}
      className="bg-card shadow-[0_0_0_1px_var(--border),0_1px_2px_rgba(0,0,0,0.04)]"
    >
      <ul className="pb-2.5 pt-[9px] text-[min(12.5px,calc((100cqw-42px)/22.3))] md:text-[min(13px,calc((100cqw-46px)/22.3))]">
        {children}
      </ul>
    </Sheet>
  );
}

const CardLine = ({ sign, children }: { sign?: "+"; children: ReactNode }) => (
  <SheetLine
    sign={sign}
    className="px-3 py-0.5 leading-[21px] [overflow-wrap:anywhere] md:px-[15px]"
  >
    {children}
  </SheetLine>
);
