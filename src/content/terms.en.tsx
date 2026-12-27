import { Points } from "@/components/public/article-parts";
import { MailAddress } from "@/components/public/mail-address";
import { TextLink } from "@/components/public/text-link";
import { siteFacts } from "./site-facts";
import type { LegalWords } from "./words";

/*
 * The terms of use in English. docs/public-pages.md says how to change
 * them.
 */

const { sourceUrl } = siteFacts();

export const terms: LegalWords = ({ Fact, privacy }) => ({
  lead: "Publish only true locations, and only for networks you run. The site keeps your file and makes it public. These terms also say plainly what the site can’t promise.",
  date: (
    <>
      Effective date: <Fact name="termsFrom" />
    </>
  ),
  sections: [
    {
      id: "agree",
      heading: "How you accept",
      body: (
        <p>
          Creating an account means you accept these terms. To see what the site
          does with your data, read the{" "}
          <TextLink href={privacy}>privacy notice</TextLink>.
        </p>
      ),
    },
    {
      id: "who",
      heading: "Who can use it",
      body: <p>You must be 18 or older to use this site.</p>,
    },
    {
      id: "you",
      heading: "What you agree to do",
      body: (
        <Points>
          <li>Publish only networks that you run.</li>
          <li>Enter true locations.</li>
          <li>
            Don’t enter a postal code that could point to someone’s home, unless
            the people who live there have agreed.
          </li>
          <li>Don’t attack or misuse the site.</li>
        </Points>
      ),
    },
    {
      id: "we",
      heading: "What the site does",
      body: (
        <>
          <p>
            The site stores your file and makes it public under a link of its
            own. That link stays the same as long as the AS number remains in
            your account.
          </p>
          <p>
            The site doesn’t promise to stay online without a break, or that
            others will read or use your file.
          </p>
        </>
      ),
    },
    {
      id: "stop",
      heading: "Suspending and deleting",
      body: (
        <>
          <p>
            If you break these terms, we may suspend your account or take down
            the file for an AS number. We will tell you why. If you disagree,
            write to <MailAddress inText />.
          </p>
          <p>
            While an account is suspended, nobody can sign in to it and its
            files are no longer public.
          </p>
          <p>
            When you are signed in, you can delete your account yourself
            whenever you want. While it is suspended, you can’t: write to us, we
            will delete it, and after 30 days it is erased.
          </p>
        </>
      ),
    },
    {
      id: "liable",
      heading: "Liability",
      body: (
        <>
          <p>As far as the law allows, the site operator isn’t liable for:</p>
          <Points>
            <li>lost profit, lost business or lost customers</li>
            <li>
              others not reading your file, reading it late or reading it
              wrongly
            </li>
            <li>indirect losses</li>
          </Points>
          <p>
            Where the law doesn’t allow a limit on liability, none applies. You
            can still go to court.
          </p>
        </>
      ),
    },
    {
      id: "own",
      heading: "Who owns what",
      body: (
        <>
          <p>
            What you enter stays yours. You give the site permission to store it
            and publish it in your file until you delete it. How long copies
            remain after you delete something is explained in the{" "}
            <TextLink href={privacy}>privacy notice</TextLink>.
          </p>
          <p>
            The site’s <TextLink href={sourceUrl}>source code</TextLink> is
            under the MIT License.
          </p>
        </>
      ),
    },
    {
      id: "change",
      heading: "If these terms change",
      body: (
        <p>
          If these terms change, we tell people with an account ahead of time
          and state when the change starts. If you don’t agree, you can delete
          your account before that day.
        </p>
      ),
    },
    {
      id: "law",
      heading: "Which law applies",
      body: (
        <p>The law of Malaysia applies, and the courts of Malaysia decide.</p>
      ),
    },
  ],
});
