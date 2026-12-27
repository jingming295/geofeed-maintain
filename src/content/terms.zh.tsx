import { Points } from "@/components/public/article-parts";
import { MailAddress } from "@/components/public/mail-address";
import { TextLink } from "@/components/public/text-link";
import { siteFacts } from "./site-facts";
import type { LegalWords } from "./words";

/*
 * The terms of use in Simplified Chinese. docs/public-pages.md says how to change
 * them.
 */

const { sourceUrl } = siteFacts();

export const terms: LegalWords = ({ Fact, privacy }) => ({
  lead: "只发布真实的位置，而且只为自己运营的网络发布。网站会保存你的文件并公开。这份使用条款也会把网站没法做出的承诺说清楚。",
  date: (
    <>
      生效日期：
      <Fact name="termsFrom" />
      。和英文版有出入时，以英文版为准。
    </>
  ),
  sections: [
    {
      id: "agree",
      heading: "怎么算同意",
      body: (
        <p>
          创建账号即表示你接受这些使用条款。网站怎么处理你的数据，写在
          <TextLink href={privacy}>隐私说明</TextLink>里。
        </p>
      ),
    },
    {
      id: "who",
      heading: "谁能用",
      body: <p>你必须年满 18 岁才能使用这个网站。</p>,
    },
    {
      id: "you",
      heading: "你要做到的",
      body: (
        <Points>
          <li>只发布你自己运营的网络。</li>
          <li>填写的位置必须真实。</li>
          <li>不要填写能定位到别人住处的邮编，除非住在那里的人已经同意。</li>
          <li>不要攻击或滥用这个网站。</li>
        </Points>
      ),
    },
    {
      id: "we",
      heading: "网站做什么",
      body: (
        <>
          <p>
            网站保存你的文件，并为它提供一个单独的公开链接。只要这个 AS
            号还在你的账号里，这个链接就不会变。
          </p>
          <p>网站不保证一直在线，也不保证别人会读取或使用你的文件。</p>
        </>
      ),
    },
    {
      id: "stop",
      heading: "停用和删除",
      body: (
        <>
          <p>
            如果你违反这些条款，账号可能被停用，某个 AS
            号发布的文件也可能被下架。届时会告诉你原因。如果你不同意，可以发邮件到{" "}
            <MailAddress inText />。
          </p>
          <p>账号停用期间，谁都无法登录，名下的文件也不会再公开。</p>
          <p>
            登录状态下，你可以随时自己删除账号。账号停用期间没法自己删，这时请发邮件联系，收到后会为你删除，30
            天后抹掉。
          </p>
        </>
      ),
    },
    {
      id: "liable",
      heading: "责任",
      body: (
        <>
          <p>在法律允许的范围内，网站管理者不对以下情况承担责任：</p>
          <Points>
            <li>利润损失、业务损失或客户流失</li>
            <li>别人没有读取、延迟读取或读错你的文件</li>
            <li>间接损失</li>
          </Points>
          <p>
            法律不允许限制责任的地方，就没有这项限制。你仍然可以向法院起诉。
          </p>
        </>
      ),
    },
    {
      id: "own",
      heading: "内容归谁",
      body: (
        <>
          <p>
            你填写的内容仍然属于你。在你删除之前，你允许网站保存这些内容，并发布到你的文件里。删除之后副本还会留多久，写在
            <TextLink href={privacy}>隐私说明</TextLink>里。
          </p>
          <p>
            网站的<TextLink href={sourceUrl}>源代码</TextLink>采用 MIT 许可证。
          </p>
        </>
      ),
    },
    {
      id: "change",
      heading: "以后要改",
      body: (
        <p>
          如果这些使用条款有改动，会在生效前通知有账号的人，并说明从哪一天开始生效。如果你不同意，可以在那一天之前删除账号。
        </p>
      ),
    },
    {
      id: "law",
      heading: "哪里的法律",
      body: <p>这些使用条款适用马来西亚法律，由马来西亚法院裁决。</p>,
    },
  ],
});
