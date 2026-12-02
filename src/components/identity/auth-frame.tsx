import { Mark } from "@/components/app/mark";

/*
 * The frame of every account screen: warm paper, the mark top left, and the
 * page's one sentence on the screen's centre line, so a wide window is balanced
 * rather than empty on the right. Phones stay left aligned. No hero panel and no
 * gradient (DESIGN.md "Do's and Don'ts"): moving from sign-in into the
 * application is one continuous page of the same notebook.
 */
export function AuthFrame({
  width = "max-w-[1200px] md:text-center",
  children,
}: {
  width?: string;
  children: React.ReactNode;
}) {
  return (
    <main className="ledger flex min-h-svh flex-col bg-background text-foreground">
      <header className="flex items-center gap-2 px-5 pt-5 md:px-12 md:pt-9">
        <Mark />
        <p className="text-[14px] font-semibold tracking-[-0.015em]">
          geofeed
          <span className="font-normal text-ink-tertiary">/maintain</span>
        </p>
      </header>
      <div className="flex flex-1 flex-col justify-center px-5 pb-16 pt-12 md:px-12 md:pb-[14vh]">
        <div className={`mx-auto w-full ${width}`}>{children}</div>
      </div>
    </main>
  );
}
