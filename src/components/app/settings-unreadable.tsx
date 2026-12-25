import { settingsReadFailed } from "@/components/app/email-settings-view";
import { noteText, sectionLabel } from "@/components/app/page-header";
import { cn } from "@/lib/utils";

/*
 * One section of `/admin/settings` that could not be read. It says so under its
 * own name, so nobody takes it for the section beside it, and it offers nothing
 * to change: a form or a switch would have to show a value nobody knows.
 */
export function SettingsUnreadable({ name }: { name: string }) {
  return (
    <section aria-label={name} className="mb-12">
      <h2 className={sectionLabel}>{name}</h2>
      <p role="status" className={cn(noteText, "mt-1.5")}>
        {settingsReadFailed}
      </p>
    </section>
  );
}
