import {
  Lines,
  Pair,
  Pairs,
  Points,
  SignUp,
  Steps,
} from "@/components/public/article-parts";
import { Data } from "@/components/public/data";
import { TextLink } from "@/components/public/text-link";
import { lines, sourcesIn } from "./guide-facts";
import type { GuideId } from "./public-pages";
import type { GuideWords } from "./words";

/*
 * The guides in English. Every fact has its source at the end of the guide;
 * docs/public-pages.md says how to check them again, and when the date changes.
 */

const date = "Last checked against the sources: 27 December 2026.";
const from = sourcesIn("en");

export const guides: Record<GuideId, GuideWords> = {
  "what-is-a-geofeed": {
    summary: "What it looks like, what it does and who reads it.",
    article: ({ guide, register }) => ({
      lead: "A geofeed is a public plain-text file where a network says where each of its address blocks is used. Location databases and websites can read it instead of relying only on estimates. It is a hint, not an order: each reader decides whether to follow it.",
      date,
      sections: [
        {
          id: "look",
          heading: "What it looks like",
          body: (
            <>
              <p>
                A geofeed is a plain-text file, one line per address block, with
                five columns separated by commas.
              </p>
              <Lines of={lines.file} />
              <Pairs>
                <Pair name="Address block">
                  <Data>192.0.2.0/24</Data>: the IP addresses this line is
                  about.
                </Pair>
                <Pair name="Country or region">
                  <Data>SG</Data>: the two-letter country or region code, here
                  Singapore.
                </Pair>
                <Pair name="Subdivision">
                  <Data>SG-01</Data>: the code of the state, province, or
                  district inside that country or region.
                </Pair>
                <Pair name="City">
                  <Data>Singapore</Data>: the city name in plain text.
                </Pair>
                <Pair name="Postal code">
                  Best left empty; it can point to one building. Keep the last
                  comma. See{" "}
                  <TextLink href={guide("geofeed-format", "postal-code")}>
                    Why the postal code stays empty
                  </TextLink>
                  .
                </Pair>
              </Pairs>
            </>
          ),
        },
        {
          id: "use",
          heading: "What it’s for",
          body: (
            <>
              <p>
                An IP address carries no physical location. Websites look it up
                to choose language and currency, decide which films to show, or
                check whether a card’s country matches the IP address’s country.
                That answer is always an estimate.
              </p>
              <p>
                When a block moves, estimates can fall behind, and websites may
                take your customers for visitors from another country. A geofeed
                lets your network publish the new place right away.
              </p>
            </>
          ),
        },
        {
          id: "readers",
          heading: "Who reads it",
          body: (
            <>
              <p>
                A geofeed is read by location databases and by companies that
                keep their own location data. No single place reaches all of
                them, which is why the file is public: any of them can come and
                read it. Three that say so themselves:
              </p>
              <Points>
                <li>
                  Google: was already reading about 400 geofeeds when RFC 8805,
                  the public document that describes the format, came out in
                  2020. Four of the document’s five authors worked there.
                </li>
                <li>
                  MaxMind: a location database that reads geofeeds and asks
                  networks to submit them through GeoIP Exchange, its platform
                  for network operators.
                </li>
                <li>
                  IPinfo: another location database; it checks its own
                  measurements first and uses your geofeed when measurement data
                  is missing or noisy.
                </li>
              </Points>
            </>
          ),
        },
        {
          id: "find",
          heading: "How others find it",
          body: (
            <p>
              Your registry (the organization where your addresses are
              registered) keeps a record for each address block. Your file’s
              HTTPS link goes into that record once, and others find it there;
              after that you only edit the file. LACNIC (Latin America) asks for
              the locations instead, though Brazil’s own registry takes a link;
              see{" "}
              <TextLink href={guide("register-geofeed")}>
                Put your geofeed where others find it
              </TextLink>
              .
            </p>
          ),
        },
        {
          id: "limits",
          heading: "What it can’t do",
          body: (
            <Points>
              <li>
                Not an order: a website or location database may treat it as a
                hint or ignore it.
              </li>
              <li>
                Not instant: readers are asked to come back about once a week.
              </li>
              <li>
                Only for blocks you run: readers are told to ignore lines about
                addresses that are not yours.
              </li>
              <li>
                Not for one home: with postal codes empty, a geofeed stops at
                the city.
              </li>
            </Points>
          ),
        },
        {
          id: "start",
          heading: "How to start",
          body: (
            <>
              <p>
                You can write a geofeed yourself in a text editor and host it
                over HTTPS. Read{" "}
                <TextLink href={guide("geofeed-format")}>
                  Geofeed format and common mistakes
                </TextLink>{" "}
                first.
              </p>
              <SignUp to={register}>
                Or let Geofeed Maintain write and host it: enter your AS number
                (your network’s number on the internet), say where each block it
                lists is used, publish, and get one HTTPS link. You still have
                to add that link at your registry yourself.
              </SignUp>
            </>
          ),
        },
      ],
      sources: [
        from(
          "rfc8805",
          "the format, who reads it, and what they may do with it",
        ),
        from("rfc9632", "how a geofeed is found through registry records"),
        from("lacnic", "entering locations instead of a link"),
        from(
          "registro-br",
          "how a block in Brazil gets its geofeed link, in Portuguese",
        ),
        from("cloudflare", "why IP location is an estimate"),
        from(
          "shopify",
          "how a shop picks market and currency by the visitor’s IP",
        ),
        from("netflix", "why titles go missing when the country is wrong"),
        from("stripe", "refusing cards when the IP and card countries differ"),
        from("maxmind", "how a network submits its geofeed"),
        from("ipinfo", "measurements first, geofeeds as a fallback"),
      ],
    }),
  },
  "ip-wrong-country": {
    summary: "How to fix it, how long it takes, and when it can’t be fixed.",
    article: ({ guide, register }) => ({
      lead: "When websites guess where your addresses are (IP geolocation) and get the country wrong, no single place can fix it everywhere; what to do depends on who runs the network. If you run it, publish a geofeed (a public file listing where your address blocks are used) and link to it at the registry where they are registered. If not, ask your internet provider or the website.",
      date,
      sections: [
        {
          id: "who",
          heading: "First, see who got it wrong",
          body: (
            <>
              <p>
                An IP address carries no location; the country a website shows
                is looked up and is only an estimate, so databases can disagree.
                A database can go wrong when an address block has moved and it
                has not noticed yet, or when it goes by the record at the
                registry (the organization where addresses are registered). That
                record tends to show where the holder of the addresses is based,
                not where they are used.
              </p>
              <Pairs>
                <Pair name="Only one website is wrong">
                  Ask that website first. It knows which location database it
                  uses, or keeps its own.
                </Pair>
                <Pair name="Several websites are wrong">
                  If you run the network, publish one file that all of them can
                  read. If not, ask your internet provider.
                </Pair>
                <Pair name="A VPN or proxy is on">
                  A VPN or proxy sends your traffic through another server, so
                  websites see that server’s country. Turn it off and look
                  again.
                </Pair>
              </Pairs>
              <p>
                <TextLink href="https://www.maxmind.com/en/geoip-demo">
                  MaxMind’s demo page
                </TextLink>{" "}
                shows, without an account, where its location database places an
                address.
              </p>
            </>
          ),
        },
        {
          id: "fix",
          heading: "You run the network: publish a geofeed",
          body: (
            <>
              <p>
                A geofeed is a plain-text file with one line for each address
                block and its location. Correcting a place means changing one
                line:
              </p>
              <Lines of={lines.moved} />
              <Steps>
                <li>
                  List every address block you want to publish, not only the
                  ones shown in the wrong country, with its country or region.
                  Subdivision (state or province) and city are optional.
                </li>
                <li>
                  Put the file at a fixed HTTPS link that opens without signing
                  in.
                </li>
                <li>
                  Add that link at the registry where your addresses are
                  registered (LACNIC takes the locations instead). This step is
                  yours to do; see{" "}
                  <TextLink href={guide("register-geofeed")}>
                    Put your geofeed where others find it
                  </TextLink>
                  .
                </li>
                <li>
                  Tell the big ones yourself: join MaxMind’s{" "}
                  <TextLink href="https://www.maxmind.com/en/geoip-exchange">
                    GeoIP Exchange
                  </TextLink>{" "}
                  (its platform for network operators) to submit your geofeed.
                  If Google puts a device in the wrong country, use its “Report
                  IP problems” page.
                </li>
              </Steps>
              <SignUp to={register}>
                Geofeed Maintain does most of the first two steps. Enter your AS
                number (your network’s number on the internet) and it lists the
                blocks your network announces; say where each one is used, and
                publish.
              </SignUp>
            </>
          ),
        },
        {
          id: "isp",
          heading: "You don’t run the network",
          body: (
            <>
              <p>
                The addresses belong to your internet provider, so the geofeed
                and the registry record are theirs to change. Tell them your IP
                address, which website is wrong, and which country you are
                really in.
              </p>
              <p>
                You can also report the problem to Google yourself on its “
                <TextLink href="https://support.google.com/websearch/contact/ip?hl=en">
                  Report IP problems
                </TextLink>
                ” page. You need to sign in with a Google account.
              </p>
              <p>
                MaxMind also accepts one-time corrections for a home IP address
                on its{" "}
                <TextLink href="https://www.maxmind.com/en/geoip-data-correction-request">
                  GeoIP data correction page
                </TextLink>
                . Without a MaxMind account, you have to confirm your email
                address within 24 hours, or nobody reviews the correction. If
                MaxMind does not accept the correction, ask your internet
                provider. A home IP address may change or be shared, so a fix
                may not last.
              </p>
            </>
          ),
        },
        {
          id: "wait",
          heading: "How long it takes",
          body: (
            <>
              <Pairs>
                <Pair name="Whoever reads your file">
                  They are asked to come back about once a week, unless your web
                  server names another interval.
                </Pair>
                <Pair name="MaxMind">
                  Submitted geofeeds are imported and checked once per business
                  day; one-time fixes are typically checked in 1 to 2 business
                  days. Accepted corrections go into the next database release.
                </Pair>
                <Pair name="Cloudflare">
                  Cloudflare keeps its own location database and has a{" "}
                  <TextLink href="https://www.cloudflare.com/lp/ip-corrections/">
                    form for corrections
                  </TextLink>
                  . When it can confirm the place, the change generally takes a
                  few business days; when it can’t, nothing changes.
                </Pair>
                <Pair name="Google">
                  Updates may take more than a month, and Google does not follow
                  up individually.
                </Pair>
              </Pairs>
              <p>
                After a location database updates, a website that keeps its own
                copy still has to download the new release. None of the
                companies in the table promises a date.
              </p>
            </>
          ),
        },
        {
          id: "limits",
          heading: "When it can’t be fixed",
          body: (
            <Points>
              <li>
                The other side trusts its own measurements first: IPinfo, a
                location database, says so openly. It looks into it when your
                geofeed and its measurements disagree, so tell IPinfo.
              </li>
              <li>
                Customers in several countries share one block: one line holds
                one location, so give each country its own smaller block and its
                own line. Geofeed Maintain can’t split a block; write that file
                by hand.
              </li>
              <li>
                You want it to show one particular home: with postal codes
                empty, the city is as close as a geofeed gets.
              </li>
            </Points>
          ),
        },
      ],
      sources: [
        from("rfc8805", "the format, how often a file is read, and its limits"),
        from("rfc9632", "the link in the registry record, read at most weekly"),
        from("lacnic", "entering locations instead of a link"),
        from(
          "cloudflare",
          "why databases disagree, and how long a correction takes",
        ),
        from(
          "lacnic-records",
          "why a registry record may not show where addresses are used",
        ),
        from("apnic-help", "websites that keep their own location data"),
        from("netflix", "turning off a VPN or proxy first"),
        from(
          "maxmind-accuracy",
          "with a VPN or proxy, the server is located, not the person",
        ),
        from(
          "maxmind",
          "geofeeds, how long checks take, and home IP address fixes",
        ),
        from(
          "maxmind-updates",
          "updates ship as full new databases to download promptly",
        ),
        from("google", "reporting a wrong country, and how long it may take"),
        from(
          "ipinfo",
          "why measurements come first, and what happens in a conflict",
        ),
      ],
    }),
  },
  "register-geofeed": {
    summary: "RIPE, APNIC, ARIN, LACNIC and AFRINIC, one by one.",
    article: ({ guide, register }) => ({
      lead: "Others find your geofeed (a public location file) through the registry where addresses are registered. At RIPE, APNIC, ARIN, and AFRINIC, its link goes into the block’s record; LACNIC asks for the locations themselves. You do this yourself, or ask whoever looks after the record: once per record, because the link stays the same.",
      date,
      sections: [
        {
          id: "which",
          heading: "Find out which registry it is",
          body: (
            <>
              <p>
                For each of your blocks, enter one of its addresses on{" "}
                <TextLink href="https://www.iana.org/whois">
                  IANA’s address lookup page
                </TextLink>{" "}
                to see which of the five regional registries to start with. Then
                look it up on that registry’s own page too (listed under “Check
                it yourself” below), because a block can move from one registry
                to another.
              </p>
              <Pairs>
                <Pair name="RIPE NCC">
                  Europe, the Middle East, and Central Asia.
                </Pair>
                <Pair name="APNIC">Asia and the Pacific.</Pair>
                <Pair name="ARIN">
                  Canada, the United States, and some Caribbean islands.
                </Pair>
                <Pair name="LACNIC">
                  Latin America and some Caribbean islands.
                </Pair>
                <Pair name="AFRINIC">Africa.</Pair>
              </Pairs>
              <p>
                If an internet provider or a national registry gave you the
                addresses, the link goes in through them. A link in the record
                of a bigger block also counts for smaller blocks inside it,
                unless a smaller block has a link of its own. Several records
                may point to one file, and one file may hold blocks from several
                registries: go through the steps below once for each record.
              </p>
            </>
          ),
        },
        {
          id: "ripe",
          heading: "RIPE",
          body: (
            <>
              <p>
                RIPE stores blocks in <Data>inetnum</Data> (IPv4) and{" "}
                <Data>inet6num</Data> (IPv6) records. Both accept one optional{" "}
                <Data>geofeed:</Data> field with an <Data>https://</Data> link:
              </p>
              <Lines of={lines.field} />
              <Steps>
                <li>
                  Search for your block on{" "}
                  <TextLink href="https://apps.db.ripe.net/db-web-ui/query">
                    RIPE’s database search page
                  </TextLink>
                  .
                </li>
                <li>
                  Choose the update option in the top right corner of the
                  result.
                </li>
                <li>
                  Sign in with your RIPE NCC Access account. RIPE may also ask
                  you to authenticate as the record’s maintainer (whoever is
                  allowed to change it).
                </li>
                <li>
                  Add the <Data>geofeed</Data> field with your{" "}
                  <Data>https://</Data> link and submit.
                </li>
              </Steps>
            </>
          ),
        },
        {
          id: "apnic",
          heading: "APNIC",
          body: (
            <>
              <p>
                APNIC uses the same <Data>geofeed:</Data> field in{" "}
                <Data>inetnum</Data> and <Data>inet6num</Data> records, one{" "}
                <Data>https://</Data> link per record:
              </p>
              <Lines of={lines.field} />
              <Steps>
                <li>
                  Sign in to MyAPNIC (APNIC’s website for members) and open
                  “Resource Manager” &gt; “Internet Resources” &gt; “IPv4” or
                  “IPv6”.
                </li>
                <li>Select your address block.</li>
                <li>
                  Pick “geofeed” from the list at the bottom and choose “Add
                  field”.
                </li>
                <li>
                  Enter your <Data>https://</Data> link and choose “Update”.
                </li>
              </Steps>
            </>
          ),
        },
        {
          id: "arin",
          heading: "ARIN",
          body: (
            <>
              <p>
                ARIN has no <Data>geofeed:</Data> field yet; a suggestion to add
                one has been open since 2024. For now the link goes into the
                record’s public comments. In ARIN’s plain-text lookup (Whois) it
                then reads:
              </p>
              <Lines of={lines.comment} />
              <Steps>
                <li>
                  Sign in to ARIN Online as an Admin, Tech, or Routing contact,
                  then open “IP Addresses” &gt; “Manage Networks”.
                </li>
                <li>
                  Choose the network’s Net Handle (its name in ARIN’s database),
                  then open “Actions” &gt; “Modify”.
                </li>
                <li>
                  In the public comments, type <Data>Geofeed</Data>, one space,
                  and your <Data>https://</Data> link (with a capital G).
                </li>
                <li>
                  Choose “Submit”. The public record updates shortly after.
                </li>
              </Steps>
            </>
          ),
        },
        {
          id: "lacnic",
          heading: "LACNIC",
          body: (
            <>
              <p>
                LACNIC asks for the locations themselves, not for a link. An
                administrator of your member organization opens the
                “Geolocation” section in MiLACNIC (LACNIC’s website for members)
                and enters the country or region, subdivision (state or
                province), and city where the addresses are used; a block can be
                split. When a location changes, change it there too.
              </p>
              <p>
                LACNIC puts everyone’s answers into{" "}
                <TextLink href="https://milacnic.lacnic.net/lacnic/geofeeds">
                  LACNIC’s public geofeed file
                </TextLink>
                .
              </p>
              <p>
                Registro.br, Brazil’s own registry, takes a link instead. The
                block’s administrative or technical contact signs in, opens the
                block under “Numeração”, chooses “Configurar Geofeed”, and
                enters the link; see{" "}
                <TextLink href="https://registro.br/tecnologia/numeracao/geofeed">
                  Registro.br’s page
                </TextLink>
                . The file must be about that block only, so each block needs
                its own. Geofeed Maintain writes one file for all blocks of an
                AS number (a network’s number on the internet), so it may not be
                accepted there if you have several.
              </p>
            </>
          ),
        },
        {
          id: "afrinic",
          heading: "AFRINIC",
          body: (
            <>
              <p>
                AFRINIC records have no <Data>geofeed:</Data> field, so the link
                goes into a <Data>remarks:</Data> line as RFC 9632, the public
                document on how a geofeed is found, describes:
              </p>
              <Lines of={lines.remark} />
              <Points>
                <li>
                  Blocks AFRINIC gave you directly: AFRINIC has to change these
                  records. Email them your link and ask them to add it; the
                  address is on{" "}
                  <TextLink href="https://afrinic.net/support#whois-geofeed">
                    AFRINIC’s help page
                  </TextLink>
                  .
                </li>
                <li>
                  Smaller blocks inside them that you recorded yourself (status{" "}
                  <Data>ASSIGNED PA</Data>): add the line in MyAFRINIC,
                  AFRINIC’s website for members, or on{" "}
                  <TextLink href="https://whois-web.afrinic.net/">
                    AFRINIC’s Whois site
                  </TextLink>
                  .
                </li>
              </Points>
            </>
          ),
        },
        {
          id: "check",
          heading: "Check it yourself",
          body: (
            <>
              <Points>
                <li>
                  Open your link in a private window: it must load over HTTPS
                  without signing in. Whether the browser shows the file or
                  downloads it, a text editor must open it as plain text.
                </li>
                <li>
                  In a remark or comment, <Data>Geofeed</Data> must start with a
                  capital G, followed by one space and one link.
                </li>
                <li>
                  Where the registry takes a link, every block in your file
                  needs it in its own record or in the record of a bigger block
                  around it. Readers must ignore lines outside the record that
                  led them to the file.
                </li>
              </Points>
              <p>
                Look your record up as a stranger would; each registry has a
                page for it.
              </p>
              <Pairs>
                <Pair name="RIPE">
                  Search on{" "}
                  <TextLink href="https://apps.db.ripe.net/db-web-ui/query">
                    RIPE’s database search page
                  </TextLink>
                  .
                </Pair>
                <Pair name="APNIC">
                  Search on{" "}
                  <TextLink href="https://wq.apnic.net/static/search.html">
                    APNIC’s database search page
                  </TextLink>
                  .
                </Pair>
                <Pair name="ARIN">
                  Search on{" "}
                  <TextLink href="https://search.arin.net/rdap/">
                    ARIN’s database search page
                  </TextLink>
                  .
                </Pair>
                <Pair name="LACNIC">
                  Search on{" "}
                  <TextLink href="https://query.milacnic.lacnic.net/">
                    LACNIC’s database search page
                  </TextLink>
                  . The locations you entered appear in its public geofeed file,
                  linked above.
                </Pair>
                <Pair name="AFRINIC">
                  Search on{" "}
                  <TextLink href="https://whois-web.afrinic.net/">
                    AFRINIC’s Whois site
                  </TextLink>
                  .
                </Pair>
              </Pairs>
              <p>
                Once the record is live, readers are asked to come back about
                once a week; see{" "}
                <TextLink href={guide("ip-wrong-country", "wait")}>
                  how long it takes
                </TextLink>
                .
              </p>
              <SignUp to={register}>
                If you have no file yet, Geofeed Maintain writes it from the
                locations you enter and gives it one HTTPS link that stays the
                same while the network stays in your account. Adding that link
                at your registry is still yours to do.
              </SignUp>
            </>
          ),
        },
      ],
      sources: [
        from(
          "rfc9632",
          "linking geofeeds in registry records and what they cover",
        ),
        from("iana", "which registry covers which part of the world"),
        from("arin-transfers", "how a block moves to another registry"),
        from("ripe-fields", "rules for the geofeed field in RIPE records"),
        from("ripe-update", "how to look up and update a RIPE record"),
        from("apnic-steps", "how to add the geofeed field in MyAPNIC"),
        from(
          "arin-modify",
          "how to change a network’s public comments in ARIN Online",
        ),
        from("arin-open", "open suggestion since 2024 to add a geofeed field"),
        from("lacnic", "entering locations in MiLACNIC and its public file"),
        from(
          "lacnic-records",
          "splitting a block: country or region, subdivision, and city",
        ),
        from(
          "registro-br",
          "how a block in Brazil gets its geofeed link, in Portuguese",
        ),
        from("afrinic", "how a geofeed link gets into an AFRINIC record"),
      ],
    }),
  },
  "geofeed-format": {
    summary: "Every column explained, for files written by hand.",
    article: ({ guide, register }) => ({
      lead: "A geofeed is a CSV file: plain text in UTF-8 (a text encoding that covers every writing system), with one address block per line and five comma-separated columns. Every location column is optional, as long as you keep all four commas. A slip in a code, a comma, or an address block can get a line skipped; each is explained below.",
      date,
      sections: [
        {
          id: "columns",
          heading: "The five columns",
          body: (
            <>
              <Pairs>
                <Pair name="Address block">
                  Required. CIDR notation (first address, slash, and how many
                  bits stay the same), such as <Data>192.0.2.0/24</Data>.
                </Pair>
                <Pair name="Country or region">
                  Optional. Two-letter code from ISO 3166-1 (the international
                  list of country and region codes), such as <Data>SG</Data> or{" "}
                  <Data>DE</Data>. Write capitals; readers should accept small
                  letters too.
                </Pair>
                <Pair name="Subdivision">
                  Optional. State, province, or district: an ISO 3166-2 code
                  that starts with the country or region code and a hyphen, such
                  as <Data>SG-01</Data> or <Data>ID-RI</Data>.
                </Pair>
                <Pair name="City">
                  Optional. Plain UTF-8 text without commas, such as{" "}
                  <Data>Singapore</Data> or <Data>São Paulo</Data>.
                </Pair>
                <Pair name="Postal code">
                  Optional, and best left empty. Keep the comma before it:{" "}
                  <Data>192.0.2.0/24,SG,SG-01,Singapore,</Data> is a complete
                  line.
                </Pair>
              </Pairs>
              <p>
                Even when columns are empty, keep all four commas so every line
                has five columns. A line with nothing after the block (such as{" "}
                <Data>192.0.2.0/24,,,,</Data>) says that this block should have
                no location.
              </p>
            </>
          ),
        },
        {
          id: "example",
          heading: "A complete example",
          body: (
            <>
              <Lines of={lines.whole} />
              <p>
                Text from <Data>#</Data> to the end of a line is a comment, and
                blank lines are ignored. IPv4 and IPv6 blocks can sit in the
                same file. Lines do not have to be equally detailed: the
                Brazilian line stops at the country, yet keeps all four commas.
              </p>
            </>
          ),
        },
        {
          id: "codes",
          heading: "Wrong codes",
          body: (
            <>
              <p>
                One slip is leaving the country letters off the subdivision.
                Every subdivision code starts with its two-letter country or
                region code and a hyphen:
              </p>
              <Lines of={lines.subdivision} />
              <Points>
                <li>
                  Three-letter codes such as <Data>USA</Data> instead of
                  two-letter <Data>US</Data>.
                </li>
                <li>
                  <Data>UK</Data> instead of <Data>GB</Data> for the United
                  Kingdom.
                </li>
                <li>Country or region and subdivision swapped.</li>
                <li>
                  A subdivision code that starts with other letters than the
                  country or region beside it: the line then names two places.
                </li>
              </Points>
              <p>
                By RFC 8805, the public document that describes the format, a
                line with a filled location column that cannot be read should be
                skipped as a whole.
              </p>
            </>
          ),
        },
        {
          id: "lines",
          heading: "Broken lines",
          body: (
            <Points>
              <li>
                A column-header line without <Data>#</Data>: the first column is
                not an address block, so readers discard it.
              </li>
              <li>
                A comma inside a city name, which shifts the remaining columns.
              </li>
              <li>
                Too few commas on a line. Keep all four even when trailing
                columns are empty.
              </li>
              <li>
                Saving in another encoding instead of UTF-8, which breaks names
                such as <Data>São Paulo</Data>.
              </li>
              <li>
                Quotation marks around values: they are allowed but never
                needed, because no column may contain a comma. Leave them out.
              </li>
            </Points>
          ),
        },
        {
          id: "blocks",
          heading: "Wrong address blocks",
          body: (
            <>
              <Points>
                <li>
                  The address is not the first one of its block: a{" "}
                  <Data>/24</Data> starts at <Data>0</Data>, so{" "}
                  <Data>203.0.113.77/24</Data> should be{" "}
                  <Data>203.0.113.0/24</Data>. Smaller blocks can start
                  elsewhere, such as <Data>203.0.113.128/25</Data>.
                </li>
                <li>
                  The same address block on two lines. Every block must appear
                  only once.
                </li>
                <li>
                  A slip in the number after the slash, such as <Data>/6</Data>{" "}
                  instead of <Data>/64</Data>.
                </li>
                <li>
                  Private addresses such as <Data>10.0.0.0/8</Data>: the
                  checking code that comes with RFC 8805 reports them as an
                  error.
                </li>
                <li>
                  Address blocks you do not run. Readers are told to ignore
                  lines outside your record at the registry (where your
                  addresses are registered).
                </li>
              </Points>
              <p>
                A smaller address block inside a bigger one is fine. For any
                address, the smallest block that contains it counts.
              </p>
            </>
          ),
        },
        {
          id: "postal-code",
          heading: "Why the postal code stays empty",
          body: (
            <p>
              A postal code can be very specific and sometimes point to a single
              building. RFC 8805 asks new files to leave it out and forbids
              publishing one that points to people without their express
              consent. The fifth column is best left empty, keeping the comma in
              front of it.
            </p>
          ),
        },
        {
          id: "before",
          heading: "Before you make it public",
          body: (
            <>
              <Points>
                <li>The link uses HTTPS.</li>
                <li>The file opens without signing in.</li>
                <li>It is plain text, not a web page or a spreadsheet.</li>
                <li>It is saved as UTF-8.</li>
                <li>
                  Every address block you want to publish is listed, not only
                  the ones shown in the wrong country.
                </li>
                <li>The link will not change when you edit the file later.</li>
              </Points>
              <p>
                Next, add the link to your record at the registry (LACNIC takes
                the locations instead); see{" "}
                <TextLink href={guide("register-geofeed")}>
                  Put your geofeed where others find it
                </TextLink>
                .
              </p>
              <SignUp to={register}>
                If you would rather not write the file by hand, Geofeed Maintain
                lets you pick codes from the ISO 3166 list, writes the lines for
                you, and shows you the changes before you publish.
              </SignUp>
            </>
          ),
        },
      ],
      sources: [
        from(
          "rfc8805",
          "the five columns, code rules, comments, and checking code",
        ),
        from(
          "rfc9632",
          "why the file must use HTTPS, plain text, and matching scope",
        ),
        from("lacnic", "entering locations instead of a link"),
        from("rfc4632", "how an address block is written"),
        from(
          "rfc4180",
          "CSV files, where double quotes around values are optional",
        ),
        from("gov-uk", "codes for the United Kingdom, all starting with GB"),
        from("ipinfo-mistakes", "mistakes seen in published geofeeds"),
      ],
    }),
  },
};
