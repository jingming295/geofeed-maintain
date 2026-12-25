/*
 * What the landing page's demonstration shows, the same in every language: a
 * made-up network on the AS number and the address blocks kept for examples,
 * its public file, and a shop that is not a real one. The words around it, and
 * what its places are called, are in `home.<language>.tsx`.
 */
export const demoNetwork = "AS64496";

/** The block that has moved, and that the demonstration puts right. */
export const movingBlock = "203.0.113.0/24";

export type City = "frankfurt" | "singapore" | "saoPaulo" | "kualaLumpur";
export type Country = "germany" | "singapore" | "brazil" | "malaysia";
/** The three grays of the address strip, the darkest first. */
export type Tone = 1 | 2 | 3;

/** How a shop greets people: in one language, with one currency. */
export type Shop = {
  /** The language it speaks, whatever language the page is in. */
  lang: string;
  greeting: string;
  item: string;
  price: string;
  delivery: string;
};

/**
 * The four places it may have moved to: how the public file writes each, and
 * how the shop greets people there once it has read the file.
 */
export const places: readonly {
  city: City;
  country: Country;
  entry: string;
  shop: Shop;
}[] = [
  {
    city: "frankfurt",
    country: "germany",
    entry: "DE,DE-HE,Frankfurt",
    shop: {
      lang: "de",
      greeting: "Deutsch · €",
      item: "Regenschirm",
      price: "22,90 €",
      delivery: "Lieferung nach Deutschland",
    },
  },
  {
    city: "singapore",
    country: "singapore",
    entry: "SG,SG-01,Singapore",
    shop: {
      lang: "en",
      greeting: "English · S$",
      item: "Umbrella",
      price: "S$32.00",
      delivery: "Ships to Singapore",
    },
  },
  {
    city: "saoPaulo",
    country: "brazil",
    entry: "BR,BR-SP,São Paulo",
    shop: {
      lang: "pt-BR",
      greeting: "Português · R$",
      item: "Guarda-chuva",
      price: "R$ 119,00",
      delivery: "Entrega no Brasil",
    },
  },
  {
    city: "kualaLumpur",
    country: "malaysia",
    entry: "MY,MY-14,Kuala Lumpur",
    shop: {
      lang: "ms",
      greeting: "Bahasa Melayu · RM",
      item: "Payung",
      price: "RM99.00",
      delivery: "Penghantaran ke Malaysia",
    },
  },
];

/**
 * The strip's 28 blocks in address order: how many, in which gray, and the city
 * the ruler names under them. The eighth is the one that moves; the public file
 * still has it in the United States, so it counts under Other.
 */
export const stripRuns: readonly {
  blocks: number;
  tone: Tone;
  city?: City;
  moving?: boolean;
}[] = [
  { blocks: 2, tone: 3 },
  { blocks: 5, tone: 3, city: "saoPaulo" },
  { blocks: 1, tone: 3, moving: true },
  { blocks: 11, tone: 1, city: "frankfurt" },
  { blocks: 7, tone: 2, city: "kualaLumpur" },
  { blocks: 2, tone: 3 },
];

/** The same blocks by country or region, as the public file has them. */
export const legend: readonly {
  country: Country | "other";
  tone: Tone;
  blocks: number;
}[] = [
  { country: "germany", tone: 1, blocks: 11 },
  { country: "malaysia", tone: 2, blocks: 7 },
  { country: "brazil", tone: 3, blocks: 5 },
  { country: "other", tone: 3, blocks: 5 },
];

/** The public file before anything is published: some of its lines. */
export const publicFile = {
  /** Its link: the one thing about it that never changes. */
  name: "geofeed.example/…/geofeed.csv",
  version: "v3",
  /** What publishing makes of it. */
  nextVersion: "v4",
  lines: [
    "198.51.100.0/24,SG,SG-01,Singapore,",
    `${movingBlock},US,US-OH,Columbus,`,
    "2001:db8:a::/48,DE,DE-HE,Frankfurt,",
    "2001:db8:b::/48,DE,DE-HE,Frankfurt,",
    "2001:db8:c::/48,DE,DE-HE,Frankfurt,",
  ],
};

/** Where the shop is, whoever it greets. */
export const shopAddress = "shop.example";

/** The shop as it greets the network's customers before it reads the change. */
export const shopBefore: Shop = {
  lang: "en",
  greeting: "English · US$",
  item: "Umbrella",
  price: "$24.00",
  delivery: "Ships to the United States",
};

/** The first of the blocks the AS number announces. */
export const announcedBlocks = [
  "192.0.2.0/24",
  "198.51.100.0/24",
  movingBlock,
  "2001:db8:a::/48",
  "2001:db8:b::/48",
];

/** An address block's entry at a registry, with the line that is added to it. */
export const registryEntry: readonly {
  name: string;
  value: string;
  added?: boolean;
}[] = [
  { name: "inetnum:", value: "203.0.113.0 - 203.0.113.255" },
  { name: "netname:", value: "EXAMPLE-NET" },
  { name: "country:", value: "DE" },
  { name: "geofeed:", value: "https://geofeed.example/…", added: true },
  { name: "status:", value: "ASSIGNED PA" },
  { name: "source:", value: "RIPE" },
];
