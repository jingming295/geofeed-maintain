"use client";

import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";
import { useRouter } from "next/navigation";
import { Check } from "lucide-react";
import {
  changesNothing,
  contacting,
  footNote,
  formFor,
  isSetUp,
  keepsPasswordFor,
  modeNames,
  modeNotes,
  newPasswordNote,
  nothingChanged,
  placeholders,
  problemText,
  readSaveReply,
  readTestReply,
  reviewNote,
  saveFailed,
  saveLimited,
  saveUnknown,
  savedLine,
  settingsHeadline,
  signInMismatch,
  testedNote,
  testFailed,
  testLimited,
  testLine,
  testNote,
  withMode,
  type EmailForm,
  type FieldName,
  type Line,
  type Refusal,
  type Tested,
} from "@/components/app/email-settings-view";
import {
  ledgerCard,
  ledgerFocus,
  noteText,
  PageHeader,
  sectionLabel,
} from "@/components/app/page-header";
import { Unfold } from "@/components/app/unfold";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { call, type ApiCall } from "@/lib/client/api";
import { cn } from "@/lib/utils";
import {
  checkEmailSettings,
  checkRecipient,
  type EmailSettings,
  type SavedEmailSettings,
  type SettingsProblem,
  type SmtpMode,
} from "@/modules/settings/domain/email";

/*
 * Ticket 9: `/admin/settings` (DESIGN.md "Components · Settings page"). One
 * card in three faces, its rows always in the same place: what is saved, the
 * same rows as inputs, and a last look at what would change, where only the
 * admin's sign-in password is left to type. Until the site can send, the card
 * opens as inputs.
 *
 *   - Every check runs here first, with the function the server runs again
 *     (`modules/settings/domain/email.ts`), so a value one of them refuses is
 *     refused by the other in the same words. What was checked is what is
 *     compared, shown and sent, never the text as typed.
 *   - A test sends one email through exactly what the card shows: what is
 *     saved, or what is filled in. Nothing is saved by it.
 *   - Only the server's word counts as saved. A lost answer may hide a save, or
 *     an email that went out, and the line then says so.
 *   - The SMTP password is only ever typed here: the page never receives it,
 *     and its input is gone while the sign-in password is asked for, so the two
 *     cannot be mixed up, by a person or by a browser's autofill.
 *
 * The header is drawn here as well, so that the page's sentence turns with the
 * first save and not a moment after it.
 */

const path = "/api/admin/settings/email";

// The gateway gets 30 seconds. An answer later than this is not coming.
const TEST_DEADLINE_MS = 35_000;

type State = {
  /** What is saved, as the server last said. */
  saved: SavedEmailSettings | null;
  step: "read" | "edit" | "review";
  /** As typed. Back finds all of it again, the SMTP password included. */
  form: EmailForm;
  /** The form once every field passed: what the review shows and a save sends. */
  checked: EmailSettings | null;
  to: string;
  signInPassword: string;
  busy: "test" | "save" | null;
  /** The last word under Test, until a setting or the recipient changes. */
  test: Line | null;
  /** How the last clear answer for exactly these settings went. */
  tested: Tested;
  /** `wrong`: the value itself is at fault, not the site or a limit. */
  problem: { field: FieldName; text: string; wrong: boolean } | null;
  /** The line under the card. */
  status: Line | null;
};

/** The card as it opens for what is saved. */
const opened = (saved: SavedEmailSettings | null) =>
  ({
    saved,
    step: isSetUp(saved) ? "read" : "edit",
    form: formFor(saved),
    checked: null,
  }) satisfies Partial<State>;

// The parts that take the focus, by their `data-at`.
type Part = FieldName | "edit" | "review" | "test";

const row =
  "grid min-h-[52px] grid-cols-[6.5rem_minmax(0,1fr)] gap-x-3 px-4 py-2.5 max-[360px]:grid-cols-[minmax(0,1fr)] sm:grid-cols-[9rem_minmax(0,1fr)]";
const mono = "font-mono text-[12.5px]";
const wrap = "[overflow-wrap:anywhere]";
// As tall as an input, with the text exactly where an input has it, so neither a
// row nor its text moves when the text becomes one. An input centres the font's
// own line, 15px here; a 19px line leaves an even 4px around that, where 18.75px
// would round and sit a pixel higher. Last in each list: a text size drops a
// line height named before it.
const still = "block py-[6.5px] leading-[19px]";
const valueText = cn(mono, wrap, still);
const quietText = cn("text-[12.5px] text-muted-foreground", still);
// The line under a control, in whole pixels too: the rows below then slide by
// whole pixels, and their text keeps its place beside its label.
const under = cn(noteText, wrap, "mt-1.5 leading-[19px]");
// An input starts its border and padding early, so what is typed in it sits
// exactly where the plain text was.
const wide =
  "-ml-[11px] w-[calc(100%+11px)] max-w-[23rem] max-[360px]:ml-0 max-[360px]:w-full";
// A wrong value is not a destructive act: ink, not red, and the focus ring
// stays the blue one.
const inked =
  "aria-invalid:border-foreground aria-invalid:focus-visible:border-primary";

/** One row of the card, the same in every face. */
function Row({
  label,
  input,
  children,
}: {
  label: string;
  /** The input this row's label names, while it has one. */
  input?: string;
  children: ReactNode;
}) {
  return (
    <div className={row}>
      <dt className="text-[13px] leading-8 text-muted-foreground">
        {input ? (
          <Label htmlFor={input} className="text-[13px] font-normal leading-8">
            {label}
          </Label>
        ) : (
          label
        )}
      </dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

function LineText({ line }: { line: Line }) {
  const words = (
    <>
      {line.said ? <span className="text-foreground">{line.said}</span> : null}
      {line.said && line.then ? " " : null}
      {line.then}
    </>
  );
  if (!line.good) return words;
  return (
    <span className="flex gap-1.5">
      <Check
        aria-hidden="true"
        className="h-[1lh] w-3.5 shrink-0 text-success"
      />
      <span className="min-w-0">{words}</span>
    </span>
  );
}

const modes: SmtpMode[] = ["tls", "starttls"];
const EASE = "cubic-bezier(0.2,0,0,1)";

/*
 * TLS or STARTTLS, in the look and with the keys of the Strip order toggle
 * (`strip-order.tsx`), 28px high. A third hand-written copy on purpose: ticket
 * 8 moves all three onto one shared control.
 */
function EncryptionSwitch({
  mode,
  disabled,
  describedBy,
  onChoose,
}: {
  mode: SmtpMode;
  disabled: boolean;
  describedBy: string;
  onChoose: (mode: SmtpMode) => void;
}) {
  const items = useRef<(HTMLButtonElement | null)[]>([]);
  const at = modes.indexOf(mode);

  const choose = (index: number) => {
    if (modes[index] !== mode) onChoose(modes[index]);
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const step =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = (at + step + modes.length) % modes.length;
    choose(next);
    items.current[next]?.focus();
  };

  return (
    <div
      role="radiogroup"
      aria-label="Encryption"
      aria-describedby={describedBy}
      onKeyDown={onKeyDown}
      className="relative inline-grid shrink-0 grid-cols-2 rounded-md bg-toggle-track p-0.5"
    >
      <span
        aria-hidden="true"
        className="absolute bottom-0.5 left-0.5 top-0.5 w-[calc(50%-2px)] rounded-sm bg-card shadow-control transition-transform duration-[120ms] motion-reduce:transition-none"
        style={{
          transform: `translateX(${at * 100}%)`,
          transitionTimingFunction: EASE,
        }}
      />
      {modes.map((each, index) => (
        <button
          key={each}
          ref={(element) => {
            items.current[index] = element;
          }}
          type="button"
          role="radio"
          aria-checked={index === at}
          tabIndex={index === at ? 0 : -1}
          disabled={disabled}
          onClick={() => choose(index)}
          className={cn(
            "relative inline-flex h-[28px] items-center justify-center whitespace-nowrap rounded-sm px-2.5 text-[12px] transition-colors duration-[120ms] disabled:pointer-events-none disabled:opacity-50",
            ledgerFocus,
            index === at
              ? "font-medium text-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {/* The hidden 500-weight copy holds the width the label takes when
              checked. */}
          <span className="grid">
            <span
              aria-hidden="true"
              className="invisible col-start-1 row-start-1 font-medium"
            >
              {modeNames[each]}
            </span>
            <span className="col-start-1 row-start-1">{modeNames[each]}</span>
          </span>
        </button>
      ))}
    </div>
  );
}

// What a row says about one set of values, and how it draws it.
type Values = Omit<EmailSettings, "password">;
const encryption = {
  say: (values: Values) => `${values.mode} ${values.port}`,
  draw: (values: Values) => (
    <span className="whitespace-nowrap">
      <span className="font-sans text-[13px] leading-none">
        {modeNames[values.mode]}, port{" "}
      </span>
      {values.port}
    </span>
  ),
};

/**
 * A row's text: what is saved; before a save, what it would become, with the
 * old value struck out when the two differ. A first save has no old value.
 */
function ValueText({
  saved,
  next,
  say,
  draw = say,
}: {
  saved: SavedEmailSettings | null;
  next: EmailSettings | null;
  say: (values: Values) => string;
  draw?: (values: Values) => ReactNode;
}) {
  const shown = next ?? saved;
  if (!shown) return null;
  if (!next || !saved) return <span className={valueText}>{draw(shown)}</span>;
  if (say(saved) === say(next))
    return (
      <span className={cn(valueText, "text-muted-foreground")}>
        {draw(next)}
      </span>
    );
  return (
    <span className={valueText}>
      <span className="sr-only">from </span>
      <span className="-mx-0.5 bg-minus-wash px-0.5 text-muted-foreground line-through decoration-foreground/25">
        {draw(saved)}
      </span>
      <span aria-hidden="true" className="text-ink-tertiary">
        {" → "}
      </span>
      <span className="sr-only"> to </span>
      {/* One box: what does not fit beside the old value starts a new line. */}
      <span className="inline-block max-w-full">{draw(next)}</span>
    </span>
  );
}

const post = (url: string, body: unknown, signal?: AbortSignal) =>
  call(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  }).catch((): ApiCall | null => null);

export function EmailSettingsPage({
  saved: loaded,
  email,
}: {
  /** What the page was served with; null when nothing has ever been saved. */
  saved: SavedEmailSettings | null;
  /** The admin's own address, where a test goes unless they say otherwise. */
  email: string;
}) {
  const router = useRouter();
  const id = useId();
  const card = useRef<HTMLFormElement>(null);
  const running = useRef(false);
  const focusNext = useRef<{ at: Part; select?: boolean } | null>(null);
  const [state, setState] = useState<State>(() => ({
    ...opened(loaded),
    to: email,
    signInPassword: "",
    busy: null,
    test: null,
    tested: null,
    problem: null,
    status: null,
  }));
  const { saved, step, form, to, signInPassword, problem } = state;
  const { test, tested, status } = state;
  const busy = state.busy !== null;
  const editing = step === "edit";
  const next = step === "review" ? state.checked : null;
  const reviewing = next !== null;

  const update = (patch: Partial<State>) =>
    setState((current) => ({ ...current, ...patch }));

  // A refreshed page says what is saved now, which another admin may have
  // changed. A card at rest shows it at once; a form in hand keeps what was
  // typed, and is compared with the new values from here on.
  const [seen, setSeen] = useState(loaded);
  if (seen !== loaded) {
    setSeen(loaded);
    update(step === "read" ? opened(loaded) : { saved: loaded });
  }

  // A disabled control drops the focus, and the button that was pressed may be
  // gone: once the card stands again, the focus goes where the next step is.
  // A value to fix is selected, ready to be typed over.
  useEffect(() => {
    const wanted = focusNext.current;
    if (!wanted || state.busy !== null) return;
    focusNext.current = null;
    const element = card.current?.querySelector<HTMLElement>(
      `[data-at="${wanted.at}"]`,
    );
    element?.focus();
    if (wanted.select && element instanceof HTMLInputElement) element.select();
  }, [state]);

  const inputId = (field: FieldName) => `${id}-${field}`;
  const lineId = (field: FieldName) => `${id}-${field}-line`;

  /** A change to the settings: an earlier answer no longer speaks for them. */
  const change = (patch: Partial<EmailForm>) =>
    update({
      form: { ...form, ...patch },
      test: null,
      tested: null,
      problem: null,
      status: null,
    });

  /** Puts what is wrong under its field and the cursor in it. */
  function complain(wrong: SettingsProblem | Refusal, patch?: Partial<State>) {
    const found = problemText(
      wrong,
      form.host,
      (wrong as Partial<Refusal>).savedHost ?? keepsPasswordFor(saved),
    );
    if (!found) return false;
    focusNext.current = { at: found.field, select: true };
    update({ ...patch, problem: { ...found, wrong: true } });
    return true;
  }

  /** The filled-in settings, checked from the top, or null with the complaint made. */
  function checkForm(): EmailSettings | null {
    const result = checkEmailSettings(form, keepsPasswordFor(saved));
    if ("values" in result) return result.values;
    complain(result.problem, { status: null });
    return null;
  }

  function edit() {
    focusNext.current = { at: "host" };
    update({ step: "edit", form: formFor(saved), problem: null, status: null });
  }

  function cancel() {
    focusNext.current = { at: "edit" };
    update({
      ...opened(saved),
      test: null,
      tested: null,
      problem: null,
      status: null,
    });
  }

  function back() {
    focusNext.current = { at: "host" };
    update({ step: "edit", signInPassword: "", problem: null });
  }

  function review() {
    const values = checkForm();
    if (!values) return;
    if (changesNothing(values, saved)) {
      focusNext.current = { at: "review" };
      update({ problem: null, status: nothingChanged });
      return;
    }
    focusNext.current = { at: "currentPassword" };
    update({
      step: "review",
      checked: values,
      signInPassword: "",
      problem: null,
      status: null,
    });
  }

  async function sendTest() {
    if (running.current) return;
    const values =
      step === "read" && saved ? { ...saved, password: null } : checkForm();
    if (!values) return;
    const recipient = checkRecipient(to);
    if ("problem" in recipient) {
      complain(recipient.problem, { test: null });
      return;
    }
    running.current = true;
    update({
      busy: "test",
      test: contacting(values.host),
      problem: null,
      ...(editing ? { status: null } : {}),
    });
    const { host, port, mode, username, password, from } = values;
    const reply = await post(
      `${path}/test`,
      {
        host,
        port,
        mode,
        username,
        password: password ?? "",
        from,
        to: recipient.to,
      },
      AbortSignal.timeout(TEST_DEADLINE_MS),
    );
    running.current = false;
    focusNext.current = { at: "test" };
    const answer = readTestReply(reply);
    switch (answer.kind) {
      case "result":
        update({
          busy: null,
          test: testLine(answer.result, { host, port, from, to: recipient.to }),
          // An answer that says nothing leaves an earlier one standing.
          ...(answer.result === "unknown"
            ? {}
            : {
                tested: answer.result === "accepted" ? "accepted" : "failed",
              }),
        });
        break;
      case "limited":
        update({ busy: null, test: testLimited(answer.retryAfter) });
        break;
      case "refused":
        // What is saved is checked as well, against what the page thinks is
        // saved: a refusal there means the page is behind, and nothing in it is
        // the person's to fix.
        if (editing && complain(answer.refusal, { busy: null, test: null }))
          break;
      // falls through
      case "failed":
        update({ busy: null, test: testFailed });
    }
    catchUp(reply);
  }

  async function save() {
    if (running.current || !next) return;
    if (signInPassword === "") {
      complain({ field: "currentPassword", reason: "missing" });
      return;
    }
    running.current = true;
    update({ busy: "save", problem: null });
    const reply = await post(path, {
      ...next,
      password: next.password ?? "",
      currentPassword: signInPassword,
    });
    running.current = false;
    // Wherever this ends short of a save, the next try starts here.
    focusNext.current = { at: "currentPassword", select: true };
    const stay = (text: string, wrong = false) =>
      update({
        busy: null,
        problem: { field: "currentPassword", text, wrong },
      });
    const answer = readSaveReply(reply);
    switch (answer.kind) {
      case "saved":
        focusNext.current = { at: "edit" };
        update({
          ...opened(answer.saved),
          signInPassword: "",
          busy: null,
          test: null,
          tested: null,
          status: savedLine(answer.saved.host, !isSetUp(saved)),
        });
        // The pages fetched ahead still hold the old settings.
        router.refresh();
        break;
      case "mismatch":
        stay(signInMismatch, true);
        break;
      case "limited":
        stay(saveLimited(answer.retryAfter));
        break;
      case "refused":
        if (
          complain(
            answer.refusal,
            answer.refusal.field === "currentPassword"
              ? { busy: null }
              : { busy: null, step: "edit", signInPassword: "", test: null },
          )
        )
          break;
      // falls through
      case "failed":
        stay(saveFailed);
        break;
      case "unknown":
        stay(saveUnknown);
    }
    catchUp(reply);
  }

  // A 401 may be an ended session, which the refreshed page sends to sign-in; a
  // 403 is an admin no more, who finds no page; a refused value means somebody
  // else has saved since.
  function catchUp(reply: ApiCall | null) {
    if (reply && [400, 401, 403].includes(reply.status)) router.refresh();
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (running.current) return;
    if (reviewing) void save();
    else if (editing) review();
  }

  /** What every input shares: its name, its line, and how it stands down. */
  const control = (field: FieldName) => ({
    "data-at": field,
    id: inputId(field),
    disabled: busy,
    "aria-describedby": lineId(field),
    "aria-invalid": (problem?.field === field && problem.wrong) || undefined,
    autoComplete: "off",
    autoCapitalize: "none",
    spellCheck: false,
  });
  /** One input of the form, and under it the line that says what is wrong. */
  const field = (
    name: "host" | "username" | "password" | "from",
    placeholder?: string,
  ) => (
    <>
      <Input
        {...control(name)}
        type={name === "password" ? "password" : "text"}
        {...(name === "password" ? { autoComplete: "new-password" } : {})}
        value={form[name]}
        placeholder={placeholder}
        onChange={(event) => change({ [name]: event.target.value })}
        className={cn(wide, inked, name !== "password" && mono)}
      />
      <p
        id={lineId(name)}
        className={cn(under, "text-foreground empty:hidden")}
      >
        {problem?.field === name ? problem.text : null}
      </p>
    </>
  );
  /** A control's own note, or in its place what is wrong. */
  const line = (name: FieldName, note: Line) => (
    <LineText line={problem?.field === name ? { said: problem.text } : note} />
  );
  const busyLabel = (what: "test" | "save", text: string, meanwhile: string) =>
    state.busy === what ? (
      <>
        <Spinner />
        {meanwhile}
      </>
    ) : (
      text
    );

  const hints = placeholders(form, saved);
  const headline = settingsHeadline(saved);
  return (
    <section>
      <PageHeader title={headline.title} note={headline.note} />
      <div className="mt-8 max-w-[760px]">
        <section aria-labelledby={`${id}-email`}>
          <h2 id={`${id}-email`} className={sectionLabel}>
            Email
          </h2>
          <form
            ref={card}
            noValidate
            aria-busy={busy}
            onSubmit={submit}
            className={cn(ledgerCard, "mt-3 overflow-hidden")}
          >
            <dl className="divide-y divide-border/60">
              <Row
                label="SMTP server"
                input={editing ? inputId("host") : undefined}
              >
                {editing ? (
                  field("host", hints.host)
                ) : (
                  <ValueText saved={saved} next={next} say={(v) => v.host} />
                )}
              </Row>

              <Row label="Encryption">
                <Unfold
                  open={editing}
                  over={
                    editing ? null : (
                      <ValueText saved={saved} next={next} {...encryption} />
                    )
                  }
                >
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    <EncryptionSwitch
                      mode={form.mode}
                      disabled={busy}
                      describedBy={lineId("port")}
                      onChoose={(mode) => change(withMode(form, mode))}
                    />
                    <span className="flex items-center gap-2 text-[13px] text-muted-foreground">
                      <Label
                        htmlFor={inputId("port")}
                        className="text-[13px] font-normal"
                      >
                        Port
                      </Label>
                      <Input
                        {...control("port")}
                        inputMode="numeric"
                        value={form.port}
                        onChange={(event) =>
                          change({ port: event.target.value })
                        }
                        className={cn("w-16 text-foreground", mono, inked)}
                      />
                    </span>
                  </div>
                </Unfold>
                <Unfold open={editing}>
                  <p id={lineId("port")} className={under}>
                    {line("port", { then: modeNotes[form.mode] })}
                  </p>
                </Unfold>
              </Row>

              <Row
                label="Username"
                input={editing ? inputId("username") : undefined}
              >
                {editing ? (
                  field("username")
                ) : (
                  <ValueText
                    saved={saved}
                    next={next}
                    say={(v) => v.username}
                  />
                )}
              </Row>

              <Row
                label="SMTP password"
                input={editing ? inputId("password") : undefined}
              >
                {editing ? (
                  field("password", hints.password)
                ) : next?.password ? (
                  <span className={cn("text-[13px]", still)}>
                    {newPasswordNote(saved)}
                  </span>
                ) : (
                  <span className={quietText}>Set</span>
                )}
              </Row>

              <Row label="From" input={editing ? inputId("from") : undefined}>
                {editing ? (
                  field("from", hints.from)
                ) : (
                  <ValueText saved={saved} next={next} say={(v) => v.from} />
                )}
              </Row>

              <Row label="Test">
                <Unfold
                  open={!reviewing}
                  over={
                    reviewing ? (
                      <div className={quietText}>
                        <LineText line={testedNote(tested)} />
                      </div>
                    ) : null
                  }
                >
                  <div className={cn("flex flex-wrap gap-2", wide)}>
                    <Input
                      {...control("to")}
                      aria-label="Send a test to"
                      value={to}
                      onChange={(event) =>
                        // Another recipient: the sentence named the old one,
                        // but the settings are as tested as before.
                        update({
                          to: event.target.value,
                          test: null,
                          problem: null,
                        })
                      }
                      onKeyDown={(event) => {
                        if (
                          event.key !== "Enter" ||
                          event.nativeEvent.isComposing
                        )
                          return;
                        event.preventDefault();
                        void sendTest();
                      }}
                      className={cn("flex-1 basis-[13rem]", mono, inked)}
                    />
                    <Button
                      data-at="test"
                      type="button"
                      variant="outline"
                      disabled={busy}
                      onClick={() => void sendTest()}
                    >
                      {busyLabel("test", "Send test email", "Sending…")}
                    </Button>
                  </div>
                </Unfold>
                {/* Mounted throughout, so every new word in it is announced. */}
                <div role="status">
                  <Unfold open={!reviewing}>
                    <p id={lineId("to")} className={under}>
                      {line("to", test ?? testNote(editing))}
                    </p>
                  </Unfold>
                </div>
              </Row>
            </dl>

            {/* Before a save the sign-in password takes the ordinary foot's
                place: that one is gone at once, the password fades in, and the
                strip slides to the height it needs. */}
            <div className="border-t border-border/60 bg-muted">
              <Unfold
                open={reviewing}
                over={
                  <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3">
                    <p
                      className={cn(
                        noteText,
                        wrap,
                        "min-w-0 flex-1 basis-[12rem]",
                      )}
                    >
                      {footNote(saved, step !== "read")}
                    </p>
                    {/* Keyed: a button that turned into a submit button while
                        it was being pressed would submit the form. */}
                    <div className="ml-auto flex gap-2">
                      {step === "read" ? (
                        <Button
                          key="edit"
                          data-at="edit"
                          type="button"
                          variant="outline"
                          aria-label="Edit email settings"
                          disabled={busy}
                          onClick={edit}
                        >
                          Edit
                        </Button>
                      ) : (
                        <Button
                          key="review"
                          data-at="review"
                          type="submit"
                          disabled={busy}
                        >
                          Save…
                        </Button>
                      )}
                      {step !== "read" && isSetUp(saved) ? (
                        <Button
                          key="cancel"
                          type="button"
                          variant="outline"
                          disabled={busy}
                          onClick={cancel}
                        >
                          Cancel
                        </Button>
                      ) : null}
                    </div>
                  </div>
                }
              >
                <div className="grid grid-cols-1 gap-x-3 px-4 pb-3.5 pt-2.5 transition-opacity duration-200 ease-[cubic-bezier(0.2,0,0,1)] starting:opacity-0 motion-reduce:transition-none sm:grid-cols-[9rem_minmax(0,1fr)]">
                  <Label
                    htmlFor={inputId("currentPassword")}
                    className="self-start text-[13px] font-normal leading-8 text-muted-foreground"
                  >
                    Your sign-in password
                  </Label>
                  <div className="min-w-0">
                    <div className="flex flex-wrap gap-2 sm:-ml-[11px]">
                      <Input
                        {...control("currentPassword")}
                        type="password"
                        autoComplete="current-password"
                        value={signInPassword}
                        onChange={(event) =>
                          update({
                            signInPassword: event.target.value,
                            problem: null,
                          })
                        }
                        className={cn(
                          "flex-1 basis-full sm:max-w-[13rem] sm:basis-[10rem]",
                          inked,
                        )}
                      />
                      <span className="flex gap-2">
                        <Button type="submit" disabled={busy}>
                          {busyLabel("save", "Save settings", "Saving…")}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          disabled={busy}
                          onClick={back}
                        >
                          Back
                        </Button>
                      </span>
                    </div>
                    <p id={lineId("currentPassword")} className={under}>
                      {line("currentPassword", {
                        then: next ? reviewNote(next.host) : "",
                      })}
                    </p>
                  </div>
                </div>
              </Unfold>
            </div>
          </form>
          <div className="min-h-12 pt-2">
            <p role="status" className={cn(noteText, wrap)}>
              {status ? <LineText line={status} /> : null}
            </p>
          </div>
        </section>
      </div>
    </section>
  );
}
