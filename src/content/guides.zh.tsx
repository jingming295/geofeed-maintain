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
 * The guides in Chinese. Every fact has its source at the end of the guide;
 * docs/public-pages.md says how to check them again, and when the date changes.
 */

const date = "最后核对：2026 年 12 月 27 日。依据都在文末。";
const from = sourcesIn("zh");

export const guides: Record<GuideId, GuideWords> = {
  "what-is-a-geofeed": {
    summary: "长什么样、有什么用、谁会来读。",
    article: ({ guide, register }) => ({
      lead: "维护网络的人可以公开一份纯文本文件，写明自己的每个地址段用在哪里，这就是 geofeed。位置数据库和网站可以来读它，不用只靠估计。它只是提示，不是命令，用不用由对方决定。",
      date,
      sections: [
        {
          id: "look",
          heading: "长什么样",
          body: (
            <>
              <p>
                geofeed 是一份纯文本文件，一行写一个地址段，用英文逗号分成五列。
              </p>
              <Lines of={lines.file} />
              <Pairs>
                <Pair name="地址段">
                  <Data>192.0.2.0/24</Data>：这一行说的就是这批 IP 地址。
                </Pair>
                <Pair name="国家或地区">
                  <Data>SG</Data>：两个字母的国家或地区代码，这里是新加坡。
                </Pair>
                <Pair name="省或州">
                  <Data>SG-01</Data>：这个国家或地区里的省或州代码。
                </Pair>
                <Pair name="城市">
                  <Data>Singapore</Data>：直接写出来的城市名。
                </Pair>
                <Pair name="邮编">
                  最好留空，因为邮编可能精确到一栋楼。最后一个逗号要留着。见
                  <TextLink href={guide("geofeed-format", "postal-code")}>
                    为什么邮编要留空
                  </TextLink>
                  。
                </Pair>
              </Pairs>
            </>
          ),
        },
        {
          id: "use",
          heading: "有什么用",
          body: (
            <>
              <p>
                IP
                地址本身不带位置。网站查它的位置，用来选语言和货币、决定能看哪些影片，或者核对银行卡的发卡国和
                IP 所在的国家是不是同一个。查出来的结果只是估计。
              </p>
              <p>
                地址段换到新地方用时，估计可能跟不上，客户打开网站，就可能被当成在别的国家。有了
                geofeed，网络可以马上把新位置公开出来。
              </p>
            </>
          ),
        },
        {
          id: "readers",
          heading: "谁会来读",
          body: (
            <>
              <p>
                来读 geofeed
                的，有位置数据库，也有自己维护位置数据的公司。没有哪一个入口能通知所有人，所以才公开这份文件：谁需要，谁就能来读。下面三家自己明确说过会读：
              </p>
              <Points>
                <li>
                  谷歌：公开的规范 RFC 8805 在 2020 年发布时，谷歌就已经在读约
                  400 份 geofeed，这份规范的五位作者里有四位在谷歌工作。
                </li>
                <li>
                  MaxMind：一家位置数据库，会读
                  geofeed，并请管网络的人把文件交到它的平台 GeoIP Exchange。
                </li>
                <li>
                  IPinfo：另一家位置数据库，先看自己的测量结果，测不到或数据不稳时，再参考你的
                  geofeed。
                </li>
              </Points>
            </>
          ),
        },
        {
          id: "find",
          heading: "别人怎么找到它",
          body: (
            <p>
              登记机构（登记这些地址的组织）会给每个地址段留一条登记记录。把文件的
              HTTPS
              链接填进这条记录，填一次，别人就会从那里找到它；以后改位置，只改文件就行。拉丁美洲的
              LACNIC 是直接填位置，不过巴西本国的登记机构收的是链接。怎么填见
              <TextLink href={guide("register-geofeed")}>
                怎么登记你的 geofeed
              </TextLink>
              。
            </p>
          ),
        },
        {
          id: "limits",
          heading: "它做不到什么",
          body: (
            <Points>
              <li>不是命令：网站或位置数据库可以只当参考，也可以不用。</li>
              <li>不会马上生效：按规范，对方大概一周才回来读一次。</li>
              <li>只管你自己的地址段：按规范，写了别人的地址也会被忽略。</li>
              <li>不指到某一户：邮编留空以后，geofeed 最多写到城市。</li>
            </Points>
          ),
        },
        {
          id: "start",
          heading: "怎么开始",
          body: (
            <>
              <p>
                你可以用纯文本编辑器自己写一份，放到 HTTPS 链接上。动手前先看{" "}
                <TextLink href={guide("geofeed-format")}>
                  geofeed 格式和常见错误
                </TextLink>
                。
              </p>
              <SignUp to={register}>
                也可以交给 Geofeed Maintain：填 AS
                号（网络在互联网上的编号），标好它列出的每个地址段的位置，点发布，就有一个
                HTTPS
                链接。把链接填到登记机构，还是要你自己去做。注册和登录后的页面目前是英文。
              </SignUp>
            </>
          ),
        },
      ],
      sources: [
        from("rfc8805", "文件格式、谁来读以及对方怎么处理"),
        from("rfc9632", "怎么通过登记记录找到 geofeed 文件"),
        from("lacnic", "不填链接、直接填位置的做法"),
        from("registro-br", "巴西地址段加 geofeed 链接（葡萄牙文）"),
        from("cloudflare", "为什么 IP 定位只是估计"),
        from("shopify", "网店按访问者 IP 选定市场和货币"),
        from("netflix", "国家认错时为何看不到影片"),
        from("stripe", "银行卡与 IP 所在国不同时可拒绝付款"),
        from("maxmind", "读取 geofeed 与提交方式"),
        from("ipinfo", "测量优先、geofeed 作为备选的做法"),
      ],
    }),
  },
  "ip-wrong-country": {
    summary: "怎么改、要等多久、哪些情况改不了。",
    article: ({ guide, register }) => ({
      lead: "网站把你的 IP 归属地认成别国时，没有一个地方能一次全改好；怎么办，看网络归谁管。网络归你管，就公开一份 geofeed（写明各地址段位置的纯文本文件），再到登记地址的机构加上链接。不归你管，就找宽带公司，或直接告诉出错的网站。",
      date,
      sections: [
        {
          id: "who",
          heading: "先看是谁认错了",
          body: (
            <>
              <p>
                IP
                地址本身不带位置。网站显示的国家是查出来的，只是估计；各家查的数据库不同，结果也可能不一样。数据库出错，可能是地址段换了地方，它还没发现；也可能是它照着登记机构（登记地址的组织）的记录走，那里多半写的是公司在哪里，不是地址用在哪里。
              </p>
              <Pairs>
                <Pair name="只有一个网站不对">
                  先问这个网站。它知道自己用哪家位置数据库，或者用的是自己的数据库。
                </Pair>
                <Pair name="好几个网站都不对">
                  网络归你管，就公开一份大家都能读的文件；不归你管，先找宽带公司。
                </Pair>
                <Pair name="开着 VPN 或代理">
                  VPN
                  和代理会把流量转到别的服务器，网站看到的是那台服务器的地址，不是你的。关掉再看一次。
                </Pair>
              </Pairs>
              <p>
                在{" "}
                <TextLink href="https://www.maxmind.com/en/geoip-demo">
                  MaxMind 演示页
                </TextLink>
                不用账号就能查到，它的位置数据库把一个地址放在哪里。
              </p>
            </>
          ),
        },
        {
          id: "fix",
          heading: "网络归你管：公布一份 geofeed",
          body: (
            <>
              <p>
                geofeed
                是纯文本文件，一行写一个地址段和它的位置。改正位置，就是改一行：
              </p>
              <Lines of={lines.moved} />
              <Steps>
                <li>
                  把要公开的地址段全列出来，别只写被认错的那几个，每行填国家或地区；省或州和城市可以不填。
                </li>
                <li>把文件放到一个固定的 HTTPS 链接上，不用登录谁都能读。</li>
                <li>
                  到登记机构把链接加进登记记录（LACNIC
                  是直接填位置）。这一步得你自己来做，方法见
                  <TextLink href={guide("register-geofeed")}>
                    怎么登记你的 geofeed
                  </TextLink>
                  。
                </li>
                <li>
                  大的几家要自己去说。MaxMind：加入{" "}
                  <TextLink href="https://www.maxmind.com/en/geoip-exchange">
                    GeoIP Exchange
                  </TextLink>
                  （给管网络的人用的平台）交
                  geofeed。谷歌：设备被认成别国时，在“报告 IP 问题”页面填报。
                </li>
              </Steps>
              <SignUp to={register}>
                前两步大半可以交给 Geofeed Maintain：填 AS
                号（网络在互联网上的编号），它会列出这个网络正在对外宣告的地址段；你标好位置，点发布。注册和登录后的页面目前是英文。
              </SignUp>
            </>
          ),
        },
        {
          id: "isp",
          heading: "网络不归你管",
          body: (
            <>
              <p>
                这些地址属于你的宽带公司，geofeed 和登记记录要由他们来改。把你的
                IP、出错的网站、你实际所在的国家告诉他们，请他们更正。
              </p>
              <p>
                你也可以自己告诉谷歌：登录谷歌账号，打开“
                <TextLink href="https://support.google.com/websearch/contact/ip?hl=zh-CN">
                  报告 IP 问题
                </TextLink>
                ”页面填一下。
              </p>
              <p>
                家里的 IP 地址，也可以自己在 MaxMind 的{" "}
                <TextLink href="https://www.maxmind.com/en/geoip-data-correction-request">
                  GeoIP 数据更正页
                </TextLink>
                报一次更正。没有 MaxMind 账号的话，要在 24
                小时内验证邮箱，不然不会有人看。MaxMind
                要是不接受这次更正，就找宽带公司。家里的 IP
                可能会换，也可能几家共用，改对了也未必长久。
              </p>
            </>
          ),
        },
        {
          id: "wait",
          heading: "要等多久",
          body: (
            <>
              <Pairs>
                <Pair name="来读文件的网站和数据库">
                  按规范，大概每周来读一次；你的服务器要是写明了别的间隔，就按那个来。
                </Pair>
                <Pair name="MaxMind">
                  交上去的 geofeed 每个工作日看一次；单次提交一般 1 到 2
                  个工作日看完，通过后进下一版数据库。
                </Pair>
                <Pair name="Cloudflare">
                  Cloudflare 自己维护位置数据库，可以
                  <TextLink href="https://www.cloudflare.com/lp/ip-corrections/">
                    填表更正
                  </TextLink>
                  。能确认位置的话，一般几个工作日内改好；确认不了就不会改。
                </Pair>
                <Pair name="谷歌">
                  更新可能要一个月以上，谷歌也不会单独回复你。
                </Pair>
              </Pairs>
              <p>
                数据库改好以后，自己存副本的网站还要换上新的一版，才看得到变化。表里这几家，没有一家保证哪天生效。
              </p>
            </>
          ),
        },
        {
          id: "limits",
          heading: "哪些情况改不了",
          body: (
            <Points>
              <li>
                对方先信自己的测量结果：位置数据库 IPinfo 明确说过会这样做。你的
                geofeed 和它测出来的不一致时，它会去查，所以值得告诉它一声。
              </li>
              <li>
                几个国家的客户共用一个地址段：一行只能写一个位置，要拆出更小的地址段，每个国家单独占一行。Geofeed
                Maintain 不能拆地址段，这种文件要自己写。
              </li>
              <li>想指到某一户人家：邮编留空以后，geofeed 最多写到城市。</li>
            </Points>
          ),
        },
      ],
      sources: [
        from("rfc8805", "geofeed 格式、多久读一次与局限"),
        from("rfc9632", "登记记录加链接、每周读取与范围"),
        from("lacnic", "不填链接、直接填位置的做法"),
        from("cloudflare", "数据库为何不一致及更正所需时间"),
        from("lacnic-records", "登记记录为何会与实际使用地不符"),
        from("apnic-help", "部分网站用自己的位置数据库及联系建议"),
        from("netflix", "国家显示不对时检查 VPN 或代理"),
        from(
          "maxmind-accuracy",
          "开着 VPN 或代理时，查到的是服务器的位置，不是本人",
        ),
        from("maxmind", "geofeed、审核时间与家里的 IP 更正"),
        from("maxmind-updates", "每次更新都是整份新数据库，要及时下载新版"),
        from("google", "怎么告诉谷歌国家不对，以及可能要等多久"),
        from("ipinfo", "测量优先及冲突排查方式"),
      ],
    }),
  },
  "register-geofeed": {
    summary: "RIPE、APNIC、ARIN、LACNIC、AFRINIC，一家一家讲。",
    article: ({ guide, register }) => ({
      lead: "别人通过登记地址的机构找到你的 geofeed（公开的地址位置文件）。在 RIPE、APNIC、ARIN 和 AFRINIC，把文件链接加进地址段的登记记录；LACNIC 则直接填位置。这一步要你自己做，或者请管这条记录的人做；链接不变，每条记录填一次就够了。",
      date,
      sections: [
        {
          id: "which",
          heading: "先找到是哪一家",
          body: (
            <>
              <p>
                每个地址段各取一个 IP，输入{" "}
                <TextLink href="https://www.iana.org/whois">
                  IANA 的 IP 查询页
                </TextLink>
                ，先看从下面哪家地区登记机构找起。再到那一家自己的查询页（列在下面“填好以后，自己查一遍”里）查一次，因为地址段可能已经转到别家。
              </p>
              <Pairs>
                <Pair name="RIPE NCC">欧洲、中东和中亚。</Pair>
                <Pair name="APNIC">亚太地区。</Pair>
                <Pair name="ARIN">加拿大、美国及部分加勒比海岛屿。</Pair>
                <Pair name="LACNIC">拉丁美洲及部分加勒比海岛屿。</Pair>
                <Pair name="AFRINIC">非洲。</Pair>
              </Pairs>
              <p>
                如果地址是上游网络服务商或本国登记机构分给你的，链接要通过他们来加。大地址段登记记录里的链接，对里面没单独设链接的小地址段也管用。多条记录可以指向同一份文件，一份文件也能合写多家登记机构的地址段：有几条记录，下面的步骤就做几遍。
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
                RIPE 用 <Data>inetnum</Data>（IPv4）和 <Data>inet6num</Data>
                （IPv6）记录存地址段。两种记录都有一个可选的{" "}
                <Data>geofeed:</Data> 字段，每条记录限填一个{" "}
                <Data>https://</Data> 链接：
              </p>
              <Lines of={lines.field} />
              <Steps>
                <li>
                  在{" "}
                  <TextLink href="https://apps.db.ripe.net/db-web-ui/query">
                    RIPE 数据库查询页
                  </TextLink>
                  搜出你的地址段。
                </li>
                <li>点结果页右上角的更新选项。</li>
                <li>
                  用 RIPE NCC Access 账号登录；RIPE
                  也可能要你再以维护者（有权改这条记录的人）的身份验证一次。
                </li>
                <li>
                  加上 <Data>geofeed</Data> 字段，填入你的 <Data>https://</Data>{" "}
                  链接再提交。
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
                APNIC 同样在 <Data>inetnum</Data> 和 <Data>inet6num</Data>{" "}
                记录里用 <Data>geofeed:</Data> 字段，每条记录限填一个{" "}
                <Data>https://</Data> 链接：
              </p>
              <Lines of={lines.field} />
              <Steps>
                <li>
                  登录 MyAPNIC（APNIC 的会员网站），依次打开“Resource Manager”
                  &gt; “Internet Resources” &gt; “IPv4”或“IPv6”。
                </li>
                <li>选中你的地址段。</li>
                <li>在底部列表里选“geofeed”，点“Add field”。</li>
                <li>
                  填入你的 <Data>https://</Data> 链接，点“Update”。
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
                ARIN 还没有 <Data>geofeed:</Data> 这一项；2024
                年有人提议加上，到现在还没有加。现在要把链接填进记录的公开备注里。在
                ARIN 的纯文本查询（Whois）里，看到的是这一行：
              </p>
              <Lines of={lines.comment} />
              <Steps>
                <li>
                  用网络的 Admin、Tech 或 Routing 联系人账号登录 ARIN
                  Online，打开“IP Addresses” &gt; “Manage Networks”。
                </li>
                <li>
                  选中网络的 Net Handle（它在 ARIN 数据库里的名称），点“Actions”
                  &gt; “Modify”。
                </li>
                <li>
                  在公开备注里写 <Data>Geofeed</Data>，空一格，再贴上你的{" "}
                  <Data>https://</Data> 链接，注意 <Data>G</Data> 要大写。
                </li>
                <li>点“Submit”提交，公开登记记录很快会更新。</li>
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
                LACNIC 要的不是链接，而是位置本身。成员机构的管理员登录
                MiLACNIC（LACNIC
                的会员网站），打开“Geolocation”页面，填好地址段实际使用的国家或地区、省或州和城市；一个地址段也可以拆开填。以后位置变了，也要回到那里改。
              </p>
              <p>
                LACNIC 会把各家填的内容合到{" "}
                <TextLink href="https://milacnic.lacnic.net/lacnic/geofeeds">
                  LACNIC 公开 geofeed 文件
                </TextLink>
                里。
              </p>
              <p>
                巴西本国的登记机构 Registro.br
                收的是链接。地址段的管理联系人或技术联系人登录后，在“Numeração”里点开地址段，选“Configurar
                Geofeed”，填上链接，见{" "}
                <TextLink href="https://registro.br/tecnologia/numeracao/geofeed">
                  Registro.br 的说明
                </TextLink>
                。文件里只能写这一个地址段，所以每个地址段要各用一份文件。Geofeed
                Maintain 把一个 AS
                号（网络在互联网上的编号）的地址段都写在同一份文件里，地址段不止一个时，那里可能不收。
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
                AFRINIC 的记录没有 <Data>geofeed:</Data> 这一项，就照公开规范
                RFC 9632（讲别人怎么找到 geofeed）的办法，把链接写进{" "}
                <Data>remarks:</Data> 行：
              </p>
              <Lines of={lines.remark} />
              <Points>
                <li>
                  AFRINIC 直接分给你的地址段：这种记录要由 AFRINIC
                  来改。把链接发邮件给他们，请他们加上；邮箱写在{" "}
                  <TextLink href="https://afrinic.net/support#whois-geofeed">
                    AFRINIC 帮助页
                  </TextLink>
                  上。
                </li>
                <li>
                  你自己在里面登记的小地址段（状态是 <Data>ASSIGNED PA</Data>
                  ）：在 MyAFRINIC（AFRINIC 的会员网站）或{" "}
                  <TextLink href="https://whois-web.afrinic.net/">
                    AFRINIC 的 Whois 网站
                  </TextLink>
                  上加这一行。
                </li>
              </Points>
            </>
          ),
        },
        {
          id: "check",
          heading: "填好以后，自己查一遍",
          body: (
            <>
              <Points>
                <li>
                  用无痕窗口打开链接：必须走
                  HTTPS、不用登录。浏览器直接显示也好，下载下来也好，用文本编辑器打开，要能看到一行一行的字。
                </li>
                <li>
                  如果填在备注里，确认 <Data>Geofeed</Data> 的 <Data>G</Data>{" "}
                  是大写，后面只跟一个空格和一条链接。
                </li>
                <li>
                  凡是填链接的登记机构，文件里的每个地址段，要么自己的登记记录里有这个链接，要么外面大地址段的记录里有。按规范，从哪条记录找来，就只认那条记录范围里的行。
                </li>
              </Points>
              <p>像外人一样查一遍登记记录，每家登记机构都有公开页面可查。</p>
              <Pairs>
                <Pair name="RIPE">
                  在{" "}
                  <TextLink href="https://apps.db.ripe.net/db-web-ui/query">
                    RIPE 数据库查询页
                  </TextLink>
                  搜你的地址段。
                </Pair>
                <Pair name="APNIC">
                  在{" "}
                  <TextLink href="https://wq.apnic.net/static/search.html">
                    APNIC 数据库查询页
                  </TextLink>
                  搜你的地址段。
                </Pair>
                <Pair name="ARIN">
                  在{" "}
                  <TextLink href="https://search.arin.net/rdap/">
                    ARIN 数据库查询页
                  </TextLink>
                  搜你的地址段。
                </Pair>
                <Pair name="LACNIC">
                  在{" "}
                  <TextLink href="https://query.milacnic.lacnic.net/">
                    LACNIC 数据库查询页
                  </TextLink>
                  搜你的地址段。填好的位置，要到上面说的公开 geofeed 文件里看。
                </Pair>
                <Pair name="AFRINIC">
                  在{" "}
                  <TextLink href="https://whois-web.afrinic.net/">
                    AFRINIC 的 Whois 网站
                  </TextLink>
                  搜你的地址段。
                </Pair>
              </Pairs>
              <p>
                记录生效后，按规范，来读文件的程序大概每周回来一次，详见
                <TextLink href={guide("ip-wrong-country", "wait")}>
                  要等多久
                </TextLink>
                。
              </p>
              <SignUp to={register}>
                还没有文件的话，Geofeed Maintain 会按你填的位置写好，再给你一个
                HTTPS
                链接；只要网络还在账号里，链接就不变。去登记机构加链接，还是要你自己做。注册和登录后的页面目前是英文。
              </SignUp>
            </>
          ),
        },
      ],
      sources: [
        from("rfc9632", "记录加链接、备注写法与适用范围"),
        from("iana", "五家登记机构各管哪些地区"),
        from("arin-transfers", "地址段怎么转到别家登记机构"),
        from("ripe-fields", "记录里的 geofeed 字段规则"),
        from("ripe-update", "怎么查询和更新 RIPE 登记记录"),
        from("apnic-steps", "在 MyAPNIC 加 geofeed 字段"),
        from("arin-modify", "在 ARIN Online 修改公开备注"),
        from("arin-open", "加 geofeed 字段的建议，2024 年提出，还没做"),
        from("lacnic", "在 MiLACNIC 填位置与汇总公开文件"),
        from("lacnic-records", "把地址段拆开，填国家或地区、省或州和城市"),
        from("registro-br", "巴西地址段加 geofeed 链接（葡萄牙文）"),
        from("afrinic", "geofeed 链接怎么加进登记记录"),
      ],
    }),
  },
  "geofeed-format": {
    summary: "每一列怎么填，写给自己手写文件的人。",
    article: ({ guide, register }) => ({
      lead: "geofeed 是 CSV 文件，就是用 UTF-8（支持各国文字的文本编码）保存的纯文本，一行一个地址段，用英文逗号分成五列。后四列都能留空，但四个逗号要留齐。代码、逗号或地址段写错，都可能让整行被跳过，下面逐项说明。",
      date,
      sections: [
        {
          id: "columns",
          heading: "五列各写什么",
          body: (
            <>
              <Pairs>
                <Pair name="地址段">
                  必填。用 CIDR 写法（起始地址、斜杠和前面多少位不变），如{" "}
                  <Data>192.0.2.0/24</Data>。
                </Pair>
                <Pair name="国家或地区">
                  可选。两个字母，出自国际通用的代码表 ISO 3166-1，如{" "}
                  <Data>SG</Data>、<Data>DE</Data>
                  。写大写最稳妥；按规范，小写也应当认得。
                </Pair>
                <Pair name="省或州">
                  可选。ISO 3166-2 代码，以国家或地区代码加连字符开头，如{" "}
                  <Data>SG-01</Data>、<Data>ID-RI</Data>。
                </Pair>
                <Pair name="城市">
                  可选。纯 UTF-8 文本，不能带英文逗号，如 <Data>Singapore</Data>
                  、<Data>São Paulo</Data>。
                </Pair>
                <Pair name="邮编">
                  可选，最好留空。保留前面的逗号，如{" "}
                  <Data>192.0.2.0/24,SG,SG-01,Singapore,</Data>。
                </Pair>
              </Pairs>
              <p>
                就算有些列留空，也要留齐四个逗号，让每行仍是五列。地址段后面全空（如{" "}
                <Data>192.0.2.0/24,,,,</Data>），意思是这个地址段不设位置。
              </p>
            </>
          ),
        },
        {
          id: "example",
          heading: "一份完整的例子",
          body: (
            <>
              <Lines of={lines.whole} />
              <p>
                从 <Data>#</Data> 到行尾是注释，空行会被忽略。IPv4 和 IPv6
                地址段可以写在同一个文件里。各行不必写得一样细：巴西那一行只写到国家，依然留着四个逗号。
              </p>
            </>
          ),
        },
        {
          id: "codes",
          heading: "代码写错",
          body: (
            <>
              <p>
                一种错法是省或州代码漏了前面的国家或地区字母。每条省或州代码都必须以两个字母的国家或地区代码加连字符开头：
              </p>
              <Lines of={lines.subdivision} />
              <Points>
                <li>
                  把两个字母的代码写成三个字母，比如把 <Data>US</Data> 写成{" "}
                  <Data>USA</Data>。
                </li>
                <li>
                  英国写成 <Data>UK</Data>，正确代码是 <Data>GB</Data>。
                </li>
                <li>把“国家或地区”和“省或州”这两列填反了。</li>
                <li>
                  省或州代码开头的字母和旁边的国家或地区对不上：一行里就有了两个地方。
                </li>
              </Points>
              <p>
                只要有一列填了却读不出来，按公开的规范 RFC
                8805，整行应当被跳过。
              </p>
            </>
          ),
        },
        {
          id: "lines",
          heading: "行写错",
          body: (
            <Points>
              <li>
                表头行前面没加 <Data>#</Data>：第一列不是地址段，整行会被丢掉。
              </li>
              <li>城市名里带了英文逗号，会把后面的列挤错位。</li>
              <li>一行少于四个逗号。就算后面的列留空，四个逗号也要留齐。</li>
              <li>
                没保存成 UTF-8 编码，像 <Data>São Paulo</Data>{" "}
                这样带重音符号的城市名会乱码。
              </li>
              <li>
                给每项内容加引号：规范允许，但用不着，因为任何一列都不能带逗号。不加更稳妥。
              </li>
            </Points>
          ),
        },
        {
          id: "blocks",
          heading: "地址段写错",
          body: (
            <>
              <Points>
                <li>
                  写的不是起始地址：<Data>/24</Data> 从 <Data>0</Data>{" "}
                  开始，所以 <Data>203.0.113.77/24</Data> 应写成{" "}
                  <Data>203.0.113.0/24</Data>。更小的地址段可以从别的数开始，如{" "}
                  <Data>203.0.113.128/25</Data>。
                </li>
                <li>同一个地址段写了两次。每个地址段只能出现一次。</li>
                <li>
                  斜杠后面的数字打错，比如把 <Data>/64</Data> 写成{" "}
                  <Data>/6</Data>。
                </li>
                <li>
                  写进 <Data>10.0.0.0/8</Data> 这类私网地址：RFC 8805
                  自带的检查代码会报错。
                </li>
                <li>
                  写了不归你管的地址段。按规范，超出你在登记机构（登记地址的组织）记录范围的行会被忽略。
                </li>
              </Points>
              <p>
                大地址段里套小地址段是可以的。一个 IP
                同时落在几个地址段里时，按最小的那个算。
              </p>
            </>
          ),
        },
        {
          id: "postal-code",
          heading: "为什么邮编要留空",
          body: (
            <p>
              邮编很细，有时会精确到一栋楼。RFC 8805
              要求新文件不要填邮编，未经对方明确同意，也不能公开能指到人的邮编。第五列最好留空，只留着前面的逗号。
            </p>
          ),
        },
        {
          id: "before",
          heading: "公开之前查一遍",
          body: (
            <>
              <Points>
                <li>链接使用 HTTPS。</li>
                <li>不用登录就能打开文件。</li>
                <li>内容是纯文本，不是网页或表格。</li>
                <li>按 UTF-8 编码保存。</li>
                <li>写全了所有要公开的地址段，不只是目前被认错的那些。</li>
                <li>以后改文件时，这个链接本身不会变。</li>
              </Points>
              <p>
                下一步是去登记机构把链接填进登记记录（LACNIC 是直接填位置），见
                <TextLink href={guide("register-geofeed")}>
                  怎么登记你的 geofeed
                </TextLink>
                。
              </p>
              <SignUp to={register}>
                不想手写的话，用 Geofeed Maintain 可以从 ISO 3166
                列表里选代码，网站帮你写好每一行，点发布前还能先看改动。注册和登录后的页面目前是英文。
              </SignUp>
            </>
          ),
        },
      ],
      sources: [
        from("rfc8805", "五列写法、代码要求、注释与查错"),
        from("rfc9632", "HTTPS 发布、纯文本要求与地址范围"),
        from("lacnic", "不填链接、直接填位置的做法"),
        from("rfc4632", "地址段的 CIDR 写法"),
        from("rfc4180", "CSV 文件格式，每项内容外面的双引号可加可不加"),
        from("gov-uk", "英国用的代码，都以 GB 开头"),
        from("ipinfo-mistakes", "公开的 geofeed 里出过的错"),
      ],
    }),
  },
};
