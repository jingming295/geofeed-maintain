import { Pair, Pairs, Points } from "@/components/public/article-parts";
import { Data } from "@/components/public/data";
import { MailAddress } from "@/components/public/mail-address";
import { OwnerLink } from "@/components/public/owner-link";
import { TextLink } from "@/components/public/text-link";
import { siteFacts } from "./site-facts";
import type { LegalWords } from "./words";

/*
 * The privacy notice in English. It says what the site does, and
 * tests/client/privacy-notice.test.ts holds it to the database and the code;
 * docs/public-pages.md says how to change it.
 */

const { issuesUrl } = siteFacts();

export const privacy: LegalWords = ({ Fact }) => ({
  lead: "We collect what the site needs to run your account, write and publish your geofeed file and stop abuse, and we count page visits. There are no ads, and we don’t sell your data.",
  date: (
    <>
      Effective date: <Fact name="noticeFrom" />
    </>
  ),
  sections: [
    {
      id: "who",
      heading: "Who is responsible",
      body: (
        <>
          <p>
            <OwnerLink /> is the site operator and is responsible for this site.
          </p>
          <p>
            For private matters, or anything about your data, write to{" "}
            <MailAddress inText />.
          </p>
          <p>
            You can also post questions and problems on{" "}
            <TextLink href={issuesUrl}>GitHub Issues</TextLink>. Everyone can
            read what is posted there, so leave out private details.
          </p>
        </>
      ),
    },
    {
      id: "what",
      heading: "What is collected",
      body: (
        <>
          <Points>
            <li>
              Your email address, when you signed up and when you verified it.
              The site also records whether your account is active, suspended or
              deleted, and whether it is an administrator account.
            </li>
            <li>
              Your password, stored only as a hash. A hash is a value worked out
              from your password that can’t be turned back into it.
            </li>
            <li>
              What your second step needs. With a passkey, we store its ID,
              public key and what your device reports: a counter of its uses,
              and whether it is or can be backed up. With an authenticator app,
              we store the encrypted secret and when a code was last used.
              Recovery codes are kept only as hashes, with when each was used.
            </li>
            <li>
              Each sign-in: when it began and when it ends, how it was
              confirmed, and the browser and system used, such as “Chrome ·
              Windows”. This record doesn’t include your IP address.
            </li>
            <li>
              The AS numbers you enter, their address blocks and the locations
              you give them. We also store the cities and postal codes you add
              and the files you publish, with the time for each. Each time you
              publish, we also record whether it worked and, if not, why.
            </li>
            <li>
              Emails the site sends you: what each was for, when, and whether it
              went out. The text is kept encrypted only while the email waits to
              go out. After that, only hashes of the links inside it remain.
            </li>
            <li>
              A log of what was done in your account and when, whether by you or
              by an administrator, such as signing in, publishing and deleting.
              If an administrator corrects a location, the log keeps both the
              old and the new one. If an administrator resets your two-step
              verification, it notes the reason and how they checked that it was
              you.
            </li>
            <li>Emails between you and us, whoever writes first.</li>
            <li>
              What the service in front of the site logs and counts when someone
              visits, with an account or without one. That is listed under{" "}
              <TextLink href="#see">Who can see it</TextLink>.
            </li>
            <li>
              What the company that sends our email logs about emails to you,
              counts of opened emails from an invisible image in each message,
              and its list of addresses that get no more emails. Details are
              under <TextLink href="#see">Who can see it</TextLink>.
            </li>
          </Points>
          <p>
            To stop abuse, the site counts attempts such as signing in or
            opening a published file, whether or not someone has an account. It
            counts them under hashes worked out from the IP address, the email
            address typed in, the account or the sign-in. The site itself
            doesn’t keep the IP address, but someone with its hash could still
            find it by trying addresses out. When a limit is reached, the
            server’s own logs may note the first 8 characters of the IP
            address’s hash.
          </p>
        </>
      ),
    },
    {
      id: "from",
      heading: "Where it comes from",
      body: (
        <Points>
          <li>
            From you: what you enter when you sign up and use the site. If
            someone else signs up using your email address, we get it from them.
          </li>
          <li>
            From your browser: its name and your system when you sign in, plus
            the IP address sent with every request. What the service in front of
            the site logs and counts comes from your browser too.
          </li>
          <li>
            From RIPEstat, a public data service for internet addresses: the
            address blocks announced by the AS numbers you enter.
          </li>
          <li>
            From an administrator: changes they make in your account, such as
            correcting a location, and what they note down when they reset your
            two-step verification.
          </li>
          <li>
            From the company that sends our email, your email provider and your
            email app: delivery logs, loads of the invisible image when an email
            is opened, and bounces, unsubscribes or spam reports that add an
            address to its list of blocked addresses. See{" "}
            <TextLink href="#see">Who can see it</TextLink>.
          </li>
        </Points>
      ),
    },
    {
      id: "for",
      heading: "What it’s used for",
      body: (
        <>
          <p>
            We use your data to open your account, sign you in, prevent abuse,
            write and publish your file, and send you emails. The site sends
            emails to verify your email address, to reset your password, and
            when an administrator resets your two-step verification. We also
            email you when we suspend your account, take a file down, or change
            this privacy notice or the terms of use.
          </p>
          <p>
            The service in front of the site delivers its pages.{" "}
            <TextLink href="#see">Who can see it</TextLink> explains what it
            logs and counts, and why.
          </p>
          <p>
            The company that sends our email delivers the site’s messages, keeps
            delivery logs, uses an invisible image to count how many emails are
            opened, and keeps a blocked list so it stops emailing addresses that
            bounce, unsubscribe or report spam. See{" "}
            <TextLink href="#see">Who can see it</TextLink>.
          </p>
          <p>We don’t use your data for ads, and we don’t sell it.</p>
        </>
      ),
    },
    {
      id: "must",
      heading: "What you have to give",
      body: (
        <>
          <p>
            You need an email address, a password and a second step, either a
            passkey or an authenticator app, to open an account. Without an AS
            number, there is nothing to publish.
          </p>
          <p>
            For each location, only the country or region is required. Adding a
            subdivision, city or postal code is up to you.
          </p>
        </>
      ),
    },
    {
      id: "see",
      heading: "Who can see it",
      body: (
        <Pairs>
          <Pair name="Everyone">
            The files you publish, which list your address blocks and their
            locations. Your email address is not included. Anyone who has
            downloaded a file can keep it, even after you delete yours.
          </Pair>
          <Pair name="Site administrators">
            Your email address, when you signed up and verified it, your account
            status, AS numbers, address blocks, locations, and the cities and
            postal codes you added. Administrators can also correct a location,
            though they can’t see your password or second step. The person
            responsible for the site also runs the server and can reach whatever
            is stored on it.
          </Pair>
          <Pair name="RIPEstat">
            The AS numbers you enter and their address blocks. The site doesn’t
            tell RIPEstat who is asking.
          </Pair>
          <Pair name="Company that sends our email">
            Your email address and the emails sent to you. Company:{" "}
            <Fact name="mailCompany" />. If your address is blocked from getting
            our emails, write to <MailAddress inText /> to ask for it to be
            taken off the blocked list.
          </Pair>
          <Pair name="Company whose server we use">
            Whatever is stored on the server. Company:{" "}
            <Fact name="serverCompany" />. Country:{" "}
            <Fact name="serverCountry" />.
          </Pair>
          <Pair name="Service in front of the site">
            Every request to the site passes through it. Company, and what it
            logs and counts: <Fact name="proxyLogs" />.
          </Pair>
          <Pair name="Google">
            Emails between you and us, whoever writes first, because our address
            is a Gmail address.
          </Pair>
          <Pair name="GitHub">
            Anything you post in GitHub Issues, where everyone can read it.
          </Pair>
          <Pair name="Authorities">Only when the law requires it.</Pair>
        </Pairs>
      ),
    },
    {
      id: "abroad",
      heading: "Whether it leaves Malaysia",
      body: (
        <p>
          <Fact name="leavesMalaysia" />
        </p>
      ),
    },
    {
      id: "keep",
      heading: "How long it’s kept",
      body: (
        <Pairs>
          <Pair name="Your account, networks and locations">
            Kept until you delete them, even if you don’t sign in for a long
            time. An address block stays with its AS number even when nobody
            announces it anymore.
          </Pair>
          <Pair name="Your password and second step">
            Until you change, replace or reset them, or your account is erased.
          </Pair>
          <Pair name="A suspended account">
            Stays until an administrator restores or deletes it. Because you
            can’t sign in while it is suspended, write to us if you want it
            deleted.
          </Pair>
          <Pair name="An account with an unverified email address">
            Once 30 days have passed since sign-up, the account is erased within
            a day, unless a verification link is still active. Each link lasts
            24 hours, so the account stays for as long as someone keeps
            requesting new links.
          </Pair>
          <Pair name="An account deleted by an administrator">
            Sign-in is blocked and its public links stop working right away.
            This can’t be undone. It is erased within a day once 30 days have
            passed.
          </Pair>
          <Pair name="An AS number whose file an administrator took down, or that an administrator deleted">
            Its file is no longer public. An administrator can put back a file
            that was taken down, but not a deleted AS number. Unless the file is
            put back, the AS number and everything under it stay until the whole
            account is erased.
          </Pair>
          <Pair name="Published files">
            The current file is the only public one, and the 4 newest others are
            kept too. Older files, as well as the files of an erased AS number
            or account, are gone within 2 days. The version number, time and
            size of each published version stay with the AS number even after
            the file itself is gone.
          </Pair>
          <Pair name="Sign-ins">
            A sign-in lasts at most 2 days. Its record stays for 30 days after
            that period ends, even if you sign out earlier.
          </Pair>
          <Pair name="Emails the site sends you">
            The message text is erased once the email goes out, or within a day
            if it can’t be sent. The rest, showing what it was for, when and
            whether it went out, is erased within 31 days.
          </Pair>
          <Pair name="Records of the company that sends our email">
            <Fact name="mailKeeps" />.
          </Pair>
          <Pair name="Publishing records">
            Kept for 90 days after publishing finishes.
          </Pair>
          <Pair name="Hashes used to count attempts">About 15 minutes.</Pair>
          <Pair name="Log of what was done">
            It has no end date. It therefore still shows when you signed in and
            published, even after the records above are gone. If you delete an
            AS number, that number and what was done with it stay in the log.
            Once your account is erased, the log keeps what was done and when,
            with no AS numbers, no notes and nothing showing whose account it
            was.
          </Pair>
          <Pair name="The server’s own logs">
            The site’s log keeps each line for about 5 weeks, and the log of the
            site’s database for about 11 weeks. Neither has email addresses,
            passwords or IP addresses. They may include the 8 characters
            mentioned above, a city or postal code you entered twice, and the
            site’s internal numbers for accounts, AS numbers and files.
          </Pair>
          <Pair name="Logs and visit counts of the service in front of the site">
            <Fact name="proxyKeeps" />.
          </Pair>
          <Pair name="Backups">
            A copy of everything the site stores is made each day, and the
            newest 14 are kept. Data that has been erased usually stays in
            backups for about 14 more days. If the site ever has to be restored
            from a backup, whatever was erased after that backup was made comes
            back.
          </Pair>
          <Pair name="Emails between you and us">
            They stay in our mailbox with no end date, as a record of what was
            asked and answered.
          </Pair>
          <Pair name="Answers from RIPEstat">
            Which AS number announces which address block is public information.
            It is kept with no end date, and who asked is not recorded.
          </Pair>
        </Pairs>
      ),
    },
    {
      id: "safe",
      heading: "How it’s protected",
      body: (
        <p>
          Everyone signs in using two-step verification. Passwords, recovery
          codes, the cookies that keep you signed in and the links in emails
          that have gone out are stored only as hashes. Authenticator app
          secrets and emails still waiting to go out are encrypted.
        </p>
      ),
    },
    {
      id: "ask",
      heading: "What you can ask for",
      body: (
        <>
          <p>
            You can ask to see your data, have it corrected, limit how it is
            used, withdraw your consent, or have it deleted.
          </p>
          <p>
            You can do much of this yourself. Correct a location, and the public
            file changes once you publish again. Delete an AS number, and its
            file goes offline right away. You can delete cities and postal codes
            that nothing uses anymore. If an administrator took down a file or
            deleted an AS number, write to us. On the account page, you can
            delete the whole account: it is erased right away and can’t be
            undone. Some things last longer, such as published files, backups
            and our emails. The list above says how long.
          </p>
          <p>
            Your email address can’t be changed on the site. For that, or for
            other requests, write to <MailAddress inText />. You will get an
            answer within 21 days. First, we check that the account belongs to
            you.
          </p>
          <p>If you can’t sign in:</p>
          <Pairs>
            <Pair name="You forgot your password">
              Reset it on the sign-in page.
            </Pair>
            <Pair name="You lost your second step and recovery codes">
              Write to us. After checking that it is you, an administrator will
              reset your two-step verification.
            </Pair>
            <Pair name="Your account is suspended">
              Write to us if you want it deleted. An administrator will delete
              it, and after 30 days it is erased.
            </Pair>
            <Pair name="You aren’t getting verification or password-reset emails">
              Your address may be on the blocked list of the company that sends
              our email, including after an accidental unsubscribe or spam
              report. That blocks verification and password-reset emails too.
              Write to <MailAddress inText /> to ask for it to be taken off the
              list.
            </Pair>
          </Pairs>
        </>
      ),
    },
    {
      id: "cookie",
      heading: "Cookies",
      body: (
        <>
          <Pairs>
            <Pair name={<Data>geofeed_pg_session</Data>}>
              Keeps you signed in. It lasts 2 days.
            </Pair>
            <Pair name={<Data>ledger-strip-order</Data>}>
              Remembers that the Overview page should show your address blocks
              sorted by location. It is set only when you choose that order,
              lasts 1 year from your last visit to that page, and goes away when
              you switch back.
            </Pair>
          </Pairs>
          <p>
            Your browser also remembers the light or dark look you chose,
            whether the sidebar is folded and, until you close the tab, the
            newest entry you have seen in the log shown on the Overview page.
            That stays on your device, even after you sign out. On pages you can
            read without signing in, the site sets no cookies. The service in
            front of the site may set a cookie of its own, and{" "}
            <TextLink href="#see">Who can see it</TextLink> says when.
          </p>
        </>
      ),
    },
    {
      id: "age",
      heading: "Under 18",
      body: <p>This site is only for people aged 18 and over.</p>,
    },
    {
      id: "date",
      heading: "Changes",
      body: (
        <p>
          The date at the top shows when this version applies from. If this
          privacy notice changes, we update that date and tell people who have
          an account.
        </p>
      ),
    },
  ],
});
