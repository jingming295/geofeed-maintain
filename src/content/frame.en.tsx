import { FooterLink } from "@/components/public/footer-link";
import { MailAddress } from "@/components/public/mail-address";
import { siteFacts } from "./site-facts";
import type { FrameWords, GuideFrameWords } from "./words";

const { owner, issuesUrl } = siteFacts();

export const frame: FrameWords = {
  label: {
    skip: "Skip to content",
    home: "Geofeed Maintain, home page",
    header: "Main",
    footer: "More",
  },
  register: "Create account",
  signIn: "Sign in",
  guides: "Guides",
  footer: {
    who: (
      <>
        Geofeed Maintain is run by{" "}
        <FooterLink href={owner.url}>{owner.name}</FooterLink>.
      </>
    ),
    issues: (
      <>
        Questions and problems:{" "}
        <FooterLink href={issuesUrl}>GitHub Issues</FooterLink>. Everyone can
        read them, so leave out anything private.
      </>
    ),
    mail: (
      <>
        Private matters and security: <MailAddress />
      </>
    ),
    legal: { privacy: "Privacy notice", terms: "Terms of use" },
    code: "Source code (MIT)",
  },
  legal: {
    home: "Home",
    onThisPage: "On this page",
    missing: "To be added",
  },
};

export const guideFrame: GuideFrameWords = {
  allGuides: "All guides",
  inThisGuide: "In this guide",
  sources: "Sources",
  keepReading: "Keep reading",
};
