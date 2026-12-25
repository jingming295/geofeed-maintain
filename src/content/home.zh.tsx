import { Data } from "@/components/public/data";
import { movingBlock } from "./demo";
import type { HomeWords } from "./words";

/** Said wherever the page asks a visitor to sign up. */
const appIsInEnglish = "注册和登录后的页面目前是英文。";

export const home: HomeWords = {
  hero: {
    lead: "要是网站把你的网络认成别的国家，吃亏的是客户：网店可能换成别国语言和货币，影片可能看不了，刷卡可能被拦。Geofeed Maintain 帮你写好并托管一个公开文件，叫 geofeed，标明每个地址段在哪里。",
    note: `给有自己 AS 号的网络用。${appIsInEnglish}`,
  },
  demo: {
    heading: "试一试",
    network: "虚构的网络，一格是一个地址段",
    legend: "每个国家或地区有几个地址段",
    other: "其他",
    cities: {
      frankfurt: "法兰克福",
      singapore: "新加坡",
      saoPaulo: "圣保罗",
      kualaLumpur: "吉隆坡",
    },
    countries: {
      germany: "德国",
      singapore: "新加坡",
      brazil: "巴西",
      malaysia: "马来西亚",
    },
    step1: {
      title: "标上位置",
      ask: (
        <>
          <Data>{movingBlock}</Data> 从美国哥伦布搬走了。它现在在哪里？
        </>
      ),
    },
    step2: {
      title: "看清楚，再发布",
      idle: "公开的文件，现在是这样写的。",
    },
    publish: "点发布，这一行就换成新位置，链接不变。",
    step3: {
      title: "等网站来读",
      idle: "有家网店，以为你的客户在美国。",
    },
    wait: "网店下次来读，就换成客户的语言和货币。",
    tip: "网络和网店都是虚构的，你在这里的操作不会保存、发布，也不会传出去。真实的网站什么时候来读、用不用，由它们自己定。",
  },
  steps: {
    heading: "换成你自己的网络，多两步",
    first: {
      when: "开头",
      title: "填你的 AS 号",
      text: "这个 AS 号最近 48 小时对外宣告过的地址段，会从全球公开数据服务 RIPEstat 读出来，不用一条条抄。",
      count: "28 个地址段",
      rest: "还有 23 个",
    },
    last: {
      when: "最后",
      title: "把链接填到登记机构",
      text: "这步要你自己去 RIPE、APNIC、ARIN 等登记地址的地方填，不在这里。填好后，位置数据库和网站就能找到你的文件。",
      example: "以 RIPE 为例",
    },
  },
  rows: {
    heading: "先说清楚",
    link: {
      title: "链接保持不变",
      text: "只要网络还在账号里，发布多少次都是同一个 HTTPS 链接，不登录就能读。文件符合 geofeed 标准 RFC 8805。",
    },
    publish: {
      title: "你点发布，文件才变",
      text: "不会自己更新，也不会替你发布。会改哪几行，公开之前先给你看。",
    },
    back: {
      title: "发错了能退回",
      text: "留着现在这版和之前四版，随时可以恢复。",
    },
    codes: {
      title: "标准代码不会写错",
      text: "国家或地区、省或州的代码从国际标准清单 ISO 3166 里选，不用自己打。城市和邮编要自己填。",
    },
    several: {
      title: "一个账号可以管多个网络",
      text: "每个 AS 号各有自己的文件和链接。",
    },
    decide: {
      title: "用不用，由网站自己定",
      text: "标准建议大约每周来读一次，也允许它们只把文件当参考。有的位置数据库会先按自己的测量来，和你的文件对不上时再核查。",
    },
  },
  end: {
    heading: "轮到你的网络了。",
    need: `需要邮箱、密码和两步验证（passkey 或验证器应用）。${appIsInEnglish}`,
  },
};
