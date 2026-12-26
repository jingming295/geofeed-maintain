"use client";

import * as React from "react";
import * as DialogPrimitive from "@ui-sdk/react/dialog";
import { XIcon } from "lucide-react";

import { cn } from "@/lib/utils";
import { buttonVariants } from "@/components/ui/button";
import { Words, type Blocks } from "@/components/ui/words";

const DialogDismissibleContext = React.createContext(true);

const noopSubscribe = () => () => {};
const getBody = () => document.body;
const getServerBody = () => undefined;

/*
 * A dialog is drawn at the end of <body>, not where it is written: opened in
 * place it would become its neighbours' last sibling, and their `space-y-*`
 * margins would move the page behind it. Resolved via `useSyncExternalStore`
 * so SSR and first hydration render into the same container, then mount into
 * `document.body`. `dismissible={false}`, while a request runs, refuses Escape,
 * a press outside, Back and the close button alike by cancelling the close
 * attempt and disabling the close control.
 */
function Dialog({
  container,
  dismissible = true,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Dialog>) {
  const body = React.useSyncExternalStore(
    noopSubscribe,
    getBody,
    getServerBody,
  );

  return (
    <DialogDismissibleContext.Provider value={dismissible}>
      <DialogPrimitive.Dialog
        container={container ?? body}
        dismissible={dismissible}
        onOpenChange={(open, details) => {
          if (!dismissible && !open) {
            details.cancel();
            return;
          }
          onOpenChange?.(open, details);
        }}
        {...props}
      />
    </DialogDismissibleContext.Provider>
  );
}

function DialogTrigger({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.DialogTrigger>) {
  return <DialogPrimitive.DialogTrigger {...props} />;
}

function DialogClose({
  ...props
}: React.ComponentProps<typeof DialogPrimitive.DialogClose>) {
  return <DialogPrimitive.DialogClose {...props} />;
}

function DialogOverlay({
  className,
  ...props
}: Omit<
  React.ComponentProps<typeof DialogPrimitive.DialogBackdrop>,
  "className"
> & { className?: string }) {
  return (
    <DialogPrimitive.DialogBackdrop
      className={cn(
        "fixed inset-0 z-50 bg-black/50 duration-200 data-ending-style:animate-out data-ending-style:fade-out-0 data-ending-style:fill-mode-forwards data-open:animate-in data-open:fade-in-0",
        className,
      )}
      {...props}
    />
  );
}

function DialogContent({
  className,
  children,
  showCloseButton = true,
  inline,
  ...props
}: Omit<
  React.ComponentProps<typeof DialogPrimitive.DialogContent>,
  "children" | "className"
> & {
  children?: Blocks;
  className?: string;
  showCloseButton?: boolean;
}) {
  const dismissible = React.useContext(DialogDismissibleContext);
  return (
    <>
      {inline ? null : <DialogOverlay />}
      <DialogPrimitive.DialogContent
        inline={inline}
        className={cn(
          "fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] shift-center gap-4 rounded-lg border bg-background p-6 shadow-lg duration-200 outline-none data-ending-style:animate-out data-ending-style:fade-out-0 data-ending-style:fill-mode-forwards data-ending-style:zoom-out-95 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 sm:max-w-lg",
          className,
        )}
        {...props}
      >
        {children}
        {showCloseButton && (
          <DialogPrimitive.DialogClose
            disabled={!dismissible}
            className="absolute top-4 right-4 rounded-xs opacity-70 ring-offset-background transition-opacity hover:opacity-100 focus-visible:ring-[3px] focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:outline-hidden disabled:pointer-events-none disabled:opacity-40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4"
          >
            <XIcon aria-hidden="true" />
            <span className="sr-only">Close</span>
          </DialogPrimitive.DialogClose>
        )}
      </DialogPrimitive.DialogContent>
    </>
  );
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-header"
      className={cn("flex flex-col gap-2 text-center sm:text-left", className)}
      {...props}
    />
  );
}

function DialogFooter({
  className,
  showCloseButton = false,
  children,
  ...props
}: Omit<React.ComponentProps<"div">, "children"> & {
  children?: Blocks;
  showCloseButton?: boolean;
}) {
  const dismissible = React.useContext(DialogDismissibleContext);
  return (
    <div
      data-slot="dialog-footer"
      className={cn(
        "flex flex-col-reverse gap-2 sm:flex-row sm:justify-end",
        className,
      )}
      {...props}
    >
      {children}
      {showCloseButton && (
        <DialogPrimitive.DialogClose
          disabled={!dismissible}
          className={buttonVariants({ variant: "outline" })}
        >
          Close
        </DialogPrimitive.DialogClose>
      )}
    </div>
  );
}

/*
 * What a dialog is about is often gone a moment before the dialog itself: its
 * title and description then change while it fades out.
 */
function DialogTitle({
  className,
  children,
  ...props
}: Omit<
  React.ComponentProps<typeof DialogPrimitive.DialogTitle>,
  "children" | "className"
> & { children: React.ReactNode; className?: string }) {
  return (
    <DialogPrimitive.DialogTitle
      className={cn("text-lg leading-none font-semibold", className)}
      {...props}
    >
      <Words className="block">{children}</Words>
    </DialogPrimitive.DialogTitle>
  );
}

function DialogDescription({
  className,
  children,
  ...props
}: Omit<
  React.ComponentProps<typeof DialogPrimitive.DialogDescription>,
  "children" | "className"
> & { children: React.ReactNode; className?: string }) {
  return (
    <DialogPrimitive.DialogDescription
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    >
      <Words className="block">{children}</Words>
    </DialogPrimitive.DialogDescription>
  );
}

export {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogOverlay,
  DialogTitle,
  DialogTrigger,
};
