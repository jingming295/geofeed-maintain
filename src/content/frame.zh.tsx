import { FooterLink } from "@/components/public/footer-link";
import { MailAddress } from "@/components/public/mail-address";
import { siteFacts } from "./site-facts";
import type { FrameWords, GuideFrameWords } from "./words";

const { owner, issuesUrl } = siteFacts();

export const frame: FrameWords = {
  label: {
    skip: "跳到正文",
    home: "Geofeed Maintain 首页",
    header: "主要链接",
    footer: "更多链接",
  },
  register: "注册账号",
  signIn: "登录",
  guides: "说明文章",
  footer: {
    who: (
      <>
        Geofeed Maintain 由{" "}
        <FooterLink href={owner.url}>{owner.name}</FooterLink> 负责。
      </>
    ),
    issues: (
      <>
        问题和建议：<FooterLink href={issuesUrl}>GitHub Issues</FooterLink>
        。那里谁都看得到，别写私人信息。
      </>
    ),
    mail: (
      <>
        私人的事和安全漏洞：
        <MailAddress />
      </>
    ),
    legal: { privacy: "隐私说明", terms: "使用条款" },
    code: "源代码（MIT）",
  },
  legal: {
    home: "首页",
    onThisPage: "这一页有什么",
    missing: "待填",
  },
};

export const guideFrame: GuideFrameWords = {
  allGuides: "全部文章",
  inThisGuide: "这篇讲什么",
  sources: "依据",
  keepReading: "接着看",
};
