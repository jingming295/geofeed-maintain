import { ArrowRight } from "lucide-react";
import { buttonVariants } from "@/components/ui/button-variants";
import { cn } from "@/lib/utils";

/** "Create account": the public pages' main button, a link to signing up. */
export function RegisterLink({
  label,
  href,
  className,
}: {
  label: string;
  href: string;
  className?: string;
}) {
  return (
    <a
      href={href}
      className={cn(
        buttonVariants(),
        "h-12 px-5 text-[16px] has-[>svg]:px-5 md:h-11",
        className,
      )}
    >
      <span>{label}</span>
      <ArrowRight aria-hidden="true" className="size-[18px]" />
    </a>
  );
}
