import { FooterLink } from "@/components/public/footer-link";
import { MailAddress } from "@/components/public/mail-address";
import { siteFacts } from "./site-facts";
import type { FrameWords } from "./words";

const { owner, issuesUrl } = siteFacts();

/** Around the privacy notice, the only page there is in Malay. */
export const frame: FrameWords = {
  label: {
    skip: "Langkau ke kandungan",
    home: "Geofeed Maintain, laman utama",
    header: "Menu utama",
    footer: "Pautan lain",
  },
  register: "Daftar akaun",
  signIn: "Log masuk",
  guides: "Panduan",
  footer: {
    who: (
      <>
        Geofeed Maintain dikendalikan oleh{" "}
        <FooterLink href={owner.url}>{owner.name}</FooterLink>.
      </>
    ),
    issues: (
      <>
        Soalan dan masalah:{" "}
        <FooterLink href={issuesUrl}>GitHub Issues</FooterLink>. Sesiapa sahaja
        boleh membacanya, jadi jangan tulis maklumat peribadi.
      </>
    ),
    mail: (
      <>
        Hal peribadi dan keselamatan: <MailAddress />
      </>
    ),
    legal: { privacy: "Notis Privasi", terms: "Terma Penggunaan" },
    code: "Kod sumber (MIT)",
  },
  legal: {
    home: "Laman utama",
    onThisPage: "Di halaman ini",
    missing: "Akan diisi",
  },
};
