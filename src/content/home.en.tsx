import { Data } from "@/components/public/data";
import { movingBlock } from "./demo";
import type { HomeWords } from "./words";

export const home: HomeWords = {
  hero: {
    lead: "When websites get your network’s country wrong, your customers feel it: shops can show the wrong language or currency, movies can go missing, cards can be declined. Geofeed Maintain is a generator that writes and hosts a geofeed, a public text file saying where each block is.",
    note: "For networks with their own AS number.",
  },
  demo: {
    heading: "Try it",
    network: "A made-up network. Each square is one address block.",
    legend: "Address blocks by country or region",
    other: "Other",
    cities: {
      frankfurt: "Frankfurt",
      singapore: "Singapore",
      saoPaulo: "São Paulo",
      kualaLumpur: "Kuala Lumpur",
    },
    countries: {
      germany: "Germany",
      singapore: "Singapore",
      brazil: "Brazil",
      malaysia: "Malaysia",
    },
    said: {
      frankfurt: {
        place: "Frankfurt, Germany",
        language: "German",
        currency: "euros",
      },
      singapore: {
        place: "Singapore",
        language: "English",
        currency: "Singapore dollars",
      },
      saoPaulo: {
        place: "São Paulo, Brazil",
        language: "Portuguese",
        currency: "Brazilian reais",
      },
      kualaLumpur: {
        place: "Kuala Lumpur, Malaysia",
        language: "Malay",
        currency: "Malaysian ringgit",
      },
    },
    step1: {
      title: "Say where it is",
      ask: (
        <>
          <Data>{movingBlock}</Data> was in Columbus, Ohio. Where is it now?
        </>
      ),
    },
    step2: {
      title: "Check it, then publish",
      idle: "The public file says this today.",
      picked: "This line will change. Nobody sees it until you publish.",
      busy: "Publishing…",
      live: "v4 is live at the same link as before.",
    },
    publish:
      "When you publish, this line changes to the new place. The link stays the same.",
    step3: {
      title: "Wait for websites to read it",
      idle: "A shop thinks your customers are in the United States.",
      live: "The file has changed. The shop hasn’t read it yet.",
      read: "The shop read it: your customers are in {country}.",
    },
    wait: "Next time the shop reads the file, it switches language and currency.",
    buttons: {
      publish: "Publish",
      busy: "Publishing",
      published: "Published",
      skip: "Skip a week",
      again: "Start over",
    },
    spoken: {
      picked:
        "The line for {block} will change to {place}, and nobody sees it until you publish.",
      busy: "Publishing the new version.",
      live: "Version 4 is live at the same link, and the shop hasn’t read it yet.",
      read: "The shop read the file, now sees your customers in {country}, and shows {language} and {currency}.",
    },
    tip: "This network and shop are made up. Nothing here is saved, published, or sent anywhere. Real websites decide for themselves when to read your file and whether to use it.",
  },
  steps: {
    heading: "On your own network, two more steps",
    first: {
      when: "At the start",
      title: "Enter your AS number",
      text: "The address blocks it announced in the last 48 hours are read from RIPEstat, a global public data service. You don’t type them in.",
      count: "28 address blocks",
      rest: "and 23 more",
    },
    last: {
      when: "At the end",
      title: "Add the link at your registry",
      text: "You add it at RIPE, APNIC, ARIN, or wherever your blocks are registered, not here. From there, location databases and websites can find your file.",
      how: "How to do it at each registry",
      example: "at RIPE, for example",
    },
  },
  rows: {
    heading: "What to expect",
    link: {
      title: "The link stays the same",
      text: "However often you publish, a network keeps one HTTPS link while it stays in your account. The file needs no sign-in to read and follows RFC 8805, the geofeed standard.",
    },
    publish: {
      title: "The file changes when you publish",
      text: "Nothing updates or publishes by itself. You see which lines will change before anyone else does.",
    },
    back: {
      title: "You can go back",
      text: "The current version and the four before it are kept, ready to restore.",
    },
    codes: {
      title: "Standard codes can’t be mistyped",
      text: "You pick the country or region and subdivision from ISO 3166, the international list of place codes. City and postal code are typed by hand.",
    },
    several: {
      title: "One account, several networks",
      text: "Each AS number has its own file and its own link.",
    },
    decide: {
      title: "Websites decide for themselves",
      text: "The standard recommends reading your file about once a week and lets any reader treat it as a hint. Some location databases go by their own measurements first and look into it when your file disagrees.",
      wait: "How long it takes",
    },
  },
  end: {
    heading: "Now do it for your network.",
    need: "You need an email address, a password, and two-step sign-in with a passkey or an authenticator app.",
  },
};
