import type { LanguageOf, PublicPageId } from "./public-pages";

/**
 * In every language of the page it stands on: one with a language missing does
 * not compile. `null` while nobody knows it.
 */
type Known<Id extends PublicPageId> = Record<LanguageOf<Id>, string> | null;

export type SiteFacts = {
  /** Who is responsible for the site. */
  owner: { name: string; url: string };
  /** Where questions and problems go, in public. */
  issuesUrl: string;
  /** For private matters and security reports. */
  email: string;
  sourceUrl: string;
  /** The day from which the privacy notice, and the terms, apply. */
  noticeFrom: Known<"privacy">;
  termsFrom: Known<"terms">;
  /**
   * The company that sends the site's email and its country, then what it keeps
   * of each email and for how long, how it counts the opened ones, and which
   * addresses get no more emails; and how long those logs, counts and list are
   * kept.
   */
  mailCompany: Known<"privacy">;
  mailKeeps: Known<"privacy">;
  /** The company whose server the site runs on, and the server's country. */
  serverCompany: Known<"privacy">;
  serverCountry: Known<"privacy">;
  /**
   * Whether data leaves Malaysia: a paragraph of its own, whole sentences. It
   * names every company again, with the countries it is in.
   */
  leavesMalaysia: Known<"privacy">;
  /**
   * The service in front of the site, its country and what it does, then what it
   * logs and counts and what for, and when it sets a cookie and how long that
   * lasts; and how long the logs and counts are kept.
   */
  proxyLogs: Known<"privacy">;
  proxyKeeps: Known<"privacy">;
};

/** The facts that may be `null`. */
export type OpenFact = {
  [Name in keyof SiteFacts]: null extends SiteFacts[Name] ? Name : never;
}[keyof SiteFacts];

/*
 * What the public pages say about who runs this site (epic 11, AD-29), and the
 * one place these are written. No test can tell whether they are true: each was
 * looked up, and some stay true only while an account at one of the companies is
 * set the way it is now, such as what the mail company records and whether
 * visits are counted. docs/public-pages.md says which facts change when a
 * company, a country or a period does.
 *
 * The words around a fact end its last sentence, so one of several sentences
 * leaves out the last full stop. Only `leavesMalaysia` is a whole paragraph.
 *
 * A site run by somebody else changes this function first and then reads the
 * privacy notice again from the top, in every language: it also says that our
 * address is a Gmail address, that whoever is responsible for the site runs the
 * server, and how long that server keeps its logs and backups. A fact nobody
 * knows there yet is `null`: the pages show that it is still missing, and
 * `tests/client/public-pages.test.ts` holds the list of those names, which is
 * empty here.
 */
export function siteFacts(): SiteFacts {
  return {
    owner: {
      name: "github.com/jingming295",
      url: "https://github.com/jingming295",
    },
    issuesUrl: "https://github.com/jingming295/geofeed-maintain/issues",
    email: "jingming295@gmail.com",
    sourceUrl: "https://github.com/jingming295/geofeed-maintain",
    noticeFrom: {
      en: "29 December 2026",
      zh: "2026 年 12 月 29 日",
      ms: "29 Disember 2026",
    },
    termsFrom: { en: "28 December 2026", zh: "2026 年 12 月 28 日" },
    mailCompany: {
      en: "Brevo, in France. For 1 month, it keeps who each email went to, the subject, when it was sent and whether it arrived, but not the text. Each email has an invisible image that loads when someone opens the message. That lets Brevo count how many emails are opened, without recording who opened them. Brevo also keeps a list of addresses that don’t work, that unsubscribed (including by accident), or that marked one of the emails as spam. An address on that list gets no more emails from this site, including verification and password-reset emails, until we take it off",
      zh: "Brevo，在法国。它会把每封邮件的收件人、主题、发送时间和是否送达保留 1 个月，不留正文。每封邮件里都有一张看不见的图片，有人打开邮件时就会加载。这样 Brevo 就能统计有多少封邮件被打开，但不记录是谁打开的。Brevo 还会留一份拒发名单，记下无效、退订过（包括误点退订）或把邮件标为垃圾邮件的邮箱。名单上的邮箱不会再收到这个网站的邮件，包括验证邮箱和重设密码的邮件，直到网站把它移出名单",
      ms: "Brevo, di Perancis. Selama 1 bulan, ia menyimpan rekod bagi setiap e-mel: penerima, subjek, masa penghantaran dan sama ada e-mel itu sampai, tetapi bukan teksnya. Setiap e-mel mengandungi imej yang tidak kelihatan, dan imej itu dimuatkan apabila seseorang membuka e-mel tersebut. Dengan cara ini, Brevo mengira berapa banyak e-mel yang dibuka, tetapi tidak merekodkan siapa yang membukanya. Brevo juga menyimpan senarai alamat yang tidak berfungsi, yang berhenti melanggan (termasuk secara tidak sengaja), atau yang menandai e-mel sebagai spam. Alamat dalam senarai itu tidak lagi menerima e-mel daripada laman web ini, termasuk e-mel pengesahan dan tetapan semula kata laluan, sehingga kami mengeluarkan alamat tersebut",
    },
    mailKeeps: {
      en: "Brevo keeps its delivery logs for 1 month. Its counts of opened emails don’t record who opened them. Its list of addresses that don’t work, unsubscribed or marked an email as spam has no end date. An address on that list stays until we take it off, even after your account is erased",
      zh: "Brevo 会把发信记录保留 1 个月。它的开信统计不记录是谁打开的。拒发名单没有到期时间，就算你的账号已经抹掉，名单上的邮箱仍会一直留着，直到网站把它移出名单",
      ms: "Brevo menyimpan log penghantarannya selama 1 bulan. Kiraan e-mel yang dibuka tidak merekodkan siapa yang membukanya. Senarai alamat yang tidak berfungsi, yang berhenti melanggan atau yang menandai e-mel sebagai spam tiada tarikh tamat. Alamat dalam senarai itu kekal sehingga kami mengeluarkannya, walaupun selepas akaun anda dihapuskan",
    },
    serverCompany: { en: "UpCloud", zh: "UpCloud", ms: "UpCloud" },
    serverCountry: { en: "Singapore", zh: "新加坡", ms: "Singapura" },
    leavesMalaysia: {
      en: "Yes. The site runs on a server in Singapore rented from UpCloud, so everything it stores is there. To send the site’s emails to you, Brevo receives your email address and those emails in France and Belgium. Some of the companies Brevo uses are in the USA too. Every request passes through Cloudflare, which delivers the pages, keeps attacks away and counts visits. What it logs and counts is in the USA and Europe. Emails between you and us are with Google, in the USA and other countries, because our mailbox is there. GitHub Issues is a service of GitHub in the USA, so what you post there is kept there. RIPEstat, in the Netherlands, gets the AS numbers and address blocks because the site asks it which AS number announces which address block. It isn’t told who is asking.",
      zh: "会。网站运行在向 UpCloud 租用的新加坡服务器上，保存的全部内容都在那里。你的邮箱和网站发给你的邮件会交给在法国和比利时的 Brevo 代发。Brevo 使用的部分公司也在美国。每次请求都会经过 Cloudflare，由它传送页面、抵挡攻击并统计访问。它记录和统计的内容在美国和欧洲。因为网站的联系邮箱在 Google，你和网站之间的往来邮件由它保存在美国和其他国家。GitHub Issues 是美国 GitHub 的服务，你在上面发的内容就留在那里。荷兰的 RIPEstat 会收到 AS 号和地址段，因为网站要向它查询哪个 AS 号宣告了哪些地址段。网站不会告诉它谁在查询。",
      ms: "Data dipindahkan ke luar Malaysia. Laman web ini beroperasi pada pelayan di Singapura yang disewa daripada UpCloud, jadi segala yang disimpannya berada di sana. Untuk menghantar e-mel daripada laman web ini kepada anda, Brevo menerima alamat e-mel anda serta e-mel tersebut di Perancis dan Belgium. Beberapa syarikat yang digunakan oleh Brevo juga berada di Amerika Syarikat. Setiap permintaan akan melalui Cloudflare, yang menyampaikan halaman, menangkis serangan dan mengira lawatan. Data yang direkodkan dan dikiranya berada di Amerika Syarikat dan Eropah. E-mel antara anda dengan kami disimpan oleh Google di Amerika Syarikat dan negara lain kerana peti mel kami berada di sana. GitHub Issues ialah perkhidmatan milik GitHub di Amerika Syarikat, jadi kiriman anda di situ disimpan di sana. RIPEstat di Belanda menerima nombor AS dan blok alamat kerana laman web ini bertanya tentang nombor AS yang mengumumkan sesuatu blok alamat. RIPEstat tidak diberitahu siapa yang bertanya.",
    },
    proxyLogs: {
      en: "Cloudflare, in the USA. It delivers the pages and keeps attacks away. To find attacks, it logs a random sample of requests and the requests it blocks: the IP address, the page requested, the browser and the time. With a small script on every page of the site, it also counts visits for us: the page, the site you came from, the country, the browser and system, the kind of device, whether you followed a link, reloaded the page or went back to it, and how fast the page loaded. We use those counts to know which pages people read. Cloudflare sets no cookie to count visits. Only when a request looks suspicious does it check the browser first and set a cookie of its own called cf_clearance. That cookie usually lasts 30 minutes",
      zh: "Cloudflare，在美国。它负责传送页面和抵挡攻击。为了发现攻击，它会随机抽样记录一部分请求，也会记录被它拦下的请求，每条记录都包含 IP 地址、请求的页面、浏览器和时间。配合每个页面上的一小段脚本，它还会为网站统计访问：打开的页面、你从哪个网站来、所在国家、浏览器和系统、设备类型、你是点链接过来还是刷新或返回页面，以及页面加载速度。这些统计用来了解大家在看哪些页面。统计访问不设 Cookie。只有在请求看起来可疑时，Cloudflare 才会先检查浏览器，再设置一个自己的 Cookie，叫 cf_clearance。这个 Cookie 通常有效 30 分钟",
      ms: "Cloudflare, di Amerika Syarikat. Ia menyampaikan halaman dan menangkis serangan. Untuk mengesan serangan, ia merekodkan sampel rawak permintaan serta permintaan yang disekatnya: alamat IP, halaman yang diminta, pelayar dan masa. Dengan skrip kecil pada setiap halaman laman web ini, ia juga mengira lawatan untuk kami: halaman yang dilawati, dari laman web mana anda datang, negara, pelayar dan sistem, jenis peranti, sama ada anda mengklik pautan, memuatkan semula halaman atau kembali ke situ, serta berapa cepat halaman itu dimuatkan. Kami menggunakan kiraan itu untuk mengetahui halaman yang dibaca oleh orang ramai. Cloudflare tidak menetapkan kuki untuk mengira lawatan. Hanya apabila sesuatu permintaan kelihatan mencurigakan, Cloudflare menyemak pelayar terlebih dahulu lalu menetapkan kukinya sendiri yang dinamakan cf_clearance. Kuki ini biasanya sah selama 30 minit",
    },
    proxyKeeps: {
      en: "In our Cloudflare dashboard, the request logs stay available for 31 days and the visit counts for 6 months. Cloudflare itself keeps its random sample of requests for up to 12 months",
      zh: "在 Cloudflare 后台里，这些请求日志可查 31 天，访问统计可查 6 个月。Cloudflare 自己会把随机抽样的请求记录最多保留 12 个月",
      ms: "Dalam papan pemuka Cloudflare kami, log permintaan kekal tersedia selama 31 hari dan kiraan lawatan selama 6 bulan. Cloudflare sendiri menyimpan sampel rawak permintaan sehingga 12 bulan",
    },
  };
}
