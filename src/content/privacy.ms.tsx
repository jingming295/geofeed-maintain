import { Pair, Pairs, Points } from "@/components/public/article-parts";
import { Data } from "@/components/public/data";
import { MailAddress } from "@/components/public/mail-address";
import { OwnerLink } from "@/components/public/owner-link";
import { TextLink } from "@/components/public/text-link";
import { siteFacts } from "./site-facts";
import type { LegalWords } from "./words";

/*
 * The privacy notice in Malay. It says what the site does, and
 * tests/client/privacy-notice.test.ts holds it to the database and the code;
 * docs/public-pages.md says how to change it.
 */

const { issuesUrl } = siteFacts();

export const privacy: LegalWords = ({ Fact }) => ({
  lead: "Kami mengumpul maklumat yang diperlukan oleh laman web ini untuk mengendalikan akaun anda, menulis dan menerbitkan fail geofeed anda serta menghalang penyalahgunaan. Kami turut mengira lawatan halaman. Tiada iklan, dan kami tidak menjual data anda.",
  date: (
    <>
      Tarikh kuat kuasa: <Fact name="noticeFrom" />. Jika terdapat perbezaan
      dengan versi bahasa Inggeris, versi bahasa Inggeris akan diguna pakai.
    </>
  ),
  sections: [
    {
      id: "who",
      heading: "Siapa yang bertanggungjawab",
      body: (
        <>
          <p>
            <OwnerLink /> ialah pengendali laman web ini dan bertanggungjawab
            terhadapnya.
          </p>
          <p>
            Untuk hal peribadi atau perkara tentang data anda, hantar e-mel ke{" "}
            <MailAddress inText />.
          </p>
          <p>
            Soalan dan masalah juga boleh dihantar ke{" "}
            <TextLink href={issuesUrl}>GitHub Issues</TextLink>. Sesiapa sahaja
            boleh membaca kiriman di situ, jadi jangan sertakan maklumat
            peribadi.
          </p>
        </>
      ),
    },
    {
      id: "what",
      heading: "Apa yang dikumpul",
      body: (
        <>
          <Points>
            <li>
              Alamat e-mel anda, masa anda mendaftar dan masa anda
              mengesahkannya. Laman web ini juga merekodkan sama ada akaun anda
              aktif, digantung atau dipadam, serta sama ada ia akaun pentadbir.
            </li>
            <li>
              Kata laluan anda, disimpan sebagai cincangan (hash) sahaja.
              Cincangan ialah nilai yang dikira daripada kata laluan dan tidak
              boleh dikembalikan kepada kata laluan asal.
            </li>
            <li>
              Maklumat yang diperlukan untuk langkah kedua log masuk anda. Bagi
              kunci laluan (passkey), kami menyimpan ID, kunci awam dan maklumat
              yang dilaporkan oleh peranti anda, iaitu kiraan penggunaan kunci
              itu serta sama ada kunci itu sudah atau boleh disandarkan. Bagi
              aplikasi pengesah, kami menyimpan kunci rahsia yang telah
              disulitkan dan masa kod kali terakhir digunakan. Kod pemulihan
              disimpan sebagai cincangan sahaja, berserta masa setiap kod
              digunakan.
            </li>
            <li>
              Setiap log masuk: masa ia bermula dan berakhir, cara
              pengesahannya, serta pelayar dan sistem yang digunakan, seperti
              “Chrome · Windows”. Rekod ini tidak mengandungi alamat IP anda.
            </li>
            <li>
              Nombor AS yang anda masukkan, blok alamatnya dan lokasi yang anda
              tetapkan. Kami turut menyimpan bandar dan poskod yang anda tambah
              serta fail yang anda terbitkan, berserta masa bagi setiap satu.
              Bagi setiap penerbitan, laman web ini juga mencatat sama ada
              penerbitan itu berjaya dan sebabnya jika gagal.
            </li>
            <li>
              E-mel yang dihantar oleh laman web ini kepada anda: tujuan setiap
              e-mel, masanya dan sama ada ia berjaya dihantar. Teksnya
              disulitkan dan disimpan hanya sementara e-mel itu menunggu untuk
              dihantar. Selepas itu, hanya cincangan pautan di dalamnya yang
              tinggal.
            </li>
            <li>
              Log tindakan yang dilakukan dalam akaun anda seperti log masuk,
              penerbitan dan pemadaman, sama ada oleh anda atau oleh pentadbir,
              berserta masanya. Jika pentadbir membetulkan sesuatu lokasi, log
              ini mencatat lokasi lama dan baharu. Jika pentadbir menetapkan
              semula pengesahan dua langkah anda, log ini mencatat sebabnya dan
              cara identiti anda disemak.
            </li>
            <li>
              E-mel antara anda dengan kami, tidak kira siapa yang menghantarnya
              dahulu.
            </li>
            <li>
              Maklumat yang direkodkan dan dikira oleh perkhidmatan di hadapan
              laman web apabila seseorang melawatnya, sama ada mempunyai akaun
              atau tidak. Perkara itu disenaraikan di bawah{" "}
              <TextLink href="#see">Siapa yang dapat melihatnya</TextLink>.
            </li>
            <li>
              Maklumat yang direkodkan oleh syarikat penghantar e-mel tentang
              e-mel kepada anda, kiraan e-mel yang dibuka melalui imej yang
              tidak kelihatan dalam setiap e-mel, serta senarai alamat yang
              tidak lagi menerima e-mel. Butirannya dinyatakan di bawah{" "}
              <TextLink href="#see">Siapa yang dapat melihatnya</TextLink>.
            </li>
          </Points>
          <p>
            Bagi menghalang penyalahgunaan, laman web ini mengira percubaan
            seperti log masuk atau membuka fail yang diterbitkan, sama ada
            seseorang itu mempunyai akaun atau tidak. Kiraan ini menggunakan
            cincangan yang dikira daripada alamat IP, alamat e-mel yang ditaip,
            akaun atau log masuk. Laman web ini sendiri tidak menyimpan alamat
            IP, tetapi sesiapa yang memiliki cincangannya masih boleh menemuinya
            dengan mencuba alamat satu demi satu. Apabila had dicapai, log
            pelayan mungkin mencatat 8 aksara pertama daripada cincangan alamat
            IP tersebut.
          </p>
        </>
      ),
    },
    {
      id: "from",
      heading: "Dari mana asalnya",
      body: (
        <Points>
          <li>
            Daripada anda: maklumat yang anda masukkan semasa mendaftar dan
            menggunakan laman web ini. Jika orang lain mendaftar menggunakan
            alamat e-mel anda, kami menerimanya daripada mereka.
          </li>
          <li>
            Daripada pelayar anda: nama pelayar dan sistem anda semasa log
            masuk, serta alamat IP yang disertakan dalam setiap permintaan.
            Maklumat yang direkodkan dan dikira oleh perkhidmatan di hadapan
            laman web juga datang daripada pelayar anda.
          </li>
          <li>
            Daripada RIPEstat, iaitu perkhidmatan data awam tentang alamat
            Internet: blok alamat yang diumumkan oleh nombor AS yang anda
            masukkan.
          </li>
          <li>
            Daripada pentadbir: perubahan yang dilakukan dalam akaun anda,
            seperti pembetulan lokasi, serta catatan yang dibuat apabila mereka
            menetapkan semula pengesahan dua langkah anda.
          </li>
          <li>
            Daripada syarikat penghantar e-mel kami, penyedia dan aplikasi e-mel
            anda: log penghantaran, pemuatan imej yang tidak kelihatan apabila
            e-mel dibuka, serta kegagalan penghantaran, tindakan berhenti
            melanggan atau laporan spam yang menyebabkan alamat dimasukkan ke
            dalam senarai sekatan syarikat itu. Lihat{" "}
            <TextLink href="#see">Siapa yang dapat melihatnya</TextLink>.
          </li>
        </Points>
      ),
    },
    {
      id: "for",
      heading: "Untuk apa data digunakan",
      body: (
        <>
          <p>
            Kami menggunakan data anda untuk membuka akaun, membolehkan anda log
            masuk, menghalang penyalahgunaan, menulis dan menerbitkan fail anda,
            serta menghantar e-mel kepada anda. Laman web ini sendiri menghantar
            e-mel untuk mengesahkan alamat e-mel anda, menetapkan semula kata
            laluan, dan memberitahu anda apabila pentadbir menetapkan semula
            pengesahan dua langkah anda. Kami juga menghantar e-mel kepada anda
            apabila kami menggantung akaun anda, menurunkan fail, atau mengubah
            notis privasi ini atau terma penggunaan.
          </p>
          <p>
            Perkhidmatan di hadapan laman web menyampaikan halamannya. Bahagian{" "}
            <TextLink href="#see">Siapa yang dapat melihatnya</TextLink>{" "}
            menerangkan perkara yang direkodkan dan dikiranya, serta tujuannya.
          </p>
          <p>
            Syarikat penghantar e-mel menyampaikan e-mel daripada laman web ini,
            menyimpan log penghantaran dan menggunakan imej yang tidak kelihatan
            untuk mengira berapa banyak e-mel yang dibuka. Ia juga menyimpan
            senarai sekatan supaya e-mel tidak lagi dihantar ke alamat yang
            penghantarannya gagal, yang berhenti melanggan atau yang melaporkan
            spam. Lihat{" "}
            <TextLink href="#see">Siapa yang dapat melihatnya</TextLink>.
          </p>
          <p>
            Kami tidak menggunakan data anda untuk iklan, dan kami tidak
            menjualnya.
          </p>
        </>
      ),
    },
    {
      id: "must",
      heading: "Apa yang wajib diberikan",
      body: (
        <>
          <p>
            Untuk membuka akaun, anda memerlukan alamat e-mel, kata laluan dan
            langkah kedua, sama ada kunci laluan atau aplikasi pengesah. Tanpa
            nombor AS, tiada apa-apa untuk diterbitkan.
          </p>
          <p>
            Bagi setiap lokasi, hanya negara atau rantau yang diperlukan. Negeri
            atau wilayah, bandar dan poskod terpulang kepada anda.
          </p>
        </>
      ),
    },
    {
      id: "see",
      heading: "Siapa yang dapat melihatnya",
      body: (
        <Pairs>
          <Pair name="Sesiapa sahaja">
            Fail yang anda terbitkan, yang menyenaraikan blok alamat anda dan
            lokasinya. Alamat e-mel anda tiada di dalamnya. Sesiapa yang telah
            memuat turun fail itu boleh menyimpannya, walaupun selepas anda
            memadam fail anda.
          </Pair>
          <Pair name="Pentadbir laman web">
            Alamat e-mel anda, masa anda mendaftar dan mengesahkannya, status
            akaun, nombor AS, blok alamat, lokasi, serta bandar dan poskod yang
            anda tambah. Pentadbir juga boleh membetulkan lokasi, tetapi tidak
            dapat melihat kata laluan atau langkah kedua anda. Orang yang
            bertanggungjawab terhadap laman web ini turut mengurus pelayan dan
            dapat mencapai apa sahaja yang disimpan pada pelayan itu.
          </Pair>
          <Pair name="RIPEstat">
            Nombor AS yang anda masukkan dan blok alamatnya. Laman web ini tidak
            memberitahu RIPEstat siapa yang bertanya.
          </Pair>
          <Pair name="Syarikat penghantar e-mel">
            Alamat e-mel anda dan e-mel yang dihantar kepada anda. Syarikat:{" "}
            <Fact name="mailCompany" />. Jika alamat anda disekat daripada
            menerima e-mel kami, hantar e-mel ke <MailAddress inText /> untuk
            meminta supaya alamat itu dikeluarkan daripada senarai sekatan.
          </Pair>
          <Pair name="Syarikat penyedia pelayan">
            Apa sahaja yang disimpan pada pelayan. Syarikat:{" "}
            <Fact name="serverCompany" />. Negara: <Fact name="serverCountry" />
            .
          </Pair>
          <Pair name="Perkhidmatan di hadapan laman web">
            Setiap permintaan ke laman web ini akan melalui perkhidmatan ini.
            Syarikat serta perkara yang direkodkan dan dikira:{" "}
            <Fact name="proxyLogs" />.
          </Pair>
          <Pair name="Google">
            E-mel antara anda dengan kami, tidak kira siapa yang menghantarnya
            dahulu, kerana alamat e-mel kami ialah alamat Gmail.
          </Pair>
          <Pair name="GitHub">
            Kiriman anda di GitHub Issues, yang boleh dibaca oleh sesiapa
            sahaja.
          </Pair>
          <Pair name="Pihak berkuasa">
            Hanya apabila dikehendaki oleh undang-undang.
          </Pair>
        </Pairs>
      ),
    },
    {
      id: "abroad",
      heading: "Pemindahan data ke luar Malaysia",
      body: (
        <p>
          <Fact name="leavesMalaysia" />
        </p>
      ),
    },
    {
      id: "keep",
      heading: "Berapa lama data disimpan",
      body: (
        <Pairs>
          <Pair name="Akaun, rangkaian dan lokasi anda">
            Disimpan sehingga anda memadamnya, walaupun anda lama tidak log
            masuk. Blok alamat kekal bersama nombor AS masing-masing walaupun
            tiada lagi pihak yang mengumumkannya.
          </Pair>
          <Pair name="Kata laluan dan langkah kedua anda">
            Sehingga anda menukar, mengganti atau menetapkan semula kata laluan
            dan langkah kedua itu, atau sehingga akaun dihapuskan.
          </Pair>
          <Pair name="Akaun yang digantung">
            Kekal sehingga pentadbir memulihkan atau memadamnya. Anda tidak
            boleh log masuk semasa akaun digantung, jadi hantar e-mel kepada
            kami jika anda mahu akaun itu dipadam.
          </Pair>
          <Pair name="Akaun dengan alamat e-mel yang belum disahkan">
            Selepas 30 hari berlalu sejak pendaftaran, akaun ini dihapuskan
            dalam masa sehari, kecuali jika masih ada pautan pengesahan yang
            sah. Setiap pautan sah selama 24 jam, jadi akaun kekal selagi
            seseorang terus meminta pautan baharu.
          </Pair>
          <Pair name="Akaun yang dipadam oleh pentadbir">
            Log masuk ke akaun ini disekat dan pautan awamnya berhenti berfungsi
            dengan segera. Akaun ini tidak boleh dipulihkan. Selepas 30 hari
            berlalu, ia dihapuskan dalam masa sehari.
          </Pair>
          <Pair name="Nombor AS yang failnya diturunkan atau yang dipadam oleh pentadbir">
            Failnya tidak lagi terbuka kepada awam. Fail yang diturunkan boleh
            dibuka semula kepada awam oleh pentadbir, manakala nombor AS yang
            dipadam tidak boleh dipulihkan. Melainkan fail itu dibuka semula
            kepada awam, nombor AS itu dan segala maklumat di bawahnya kekal
            sehingga keseluruhan akaun dihapuskan.
          </Pair>
          <Pair name="Fail yang diterbitkan">
            Hanya fail semasa yang terbuka kepada awam, dan 4 fail lain yang
            terkini turut disimpan. Fail yang lebih lama, serta fail bagi nombor
            AS atau akaun yang telah dihapuskan, akan dihapuskan dalam tempoh 2
            hari. Nombor versi, masa dan saiz setiap versi yang diterbitkan
            kekal bersama nombor AS walaupun failnya sudah tiada.
          </Pair>
          <Pair name="Rekod log masuk">
            Setiap log masuk sah paling lama 2 hari. Rekodnya disimpan selama 30
            hari selepas tempoh itu tamat, walaupun anda log keluar lebih awal.
          </Pair>
          <Pair name="E-mel yang dihantar oleh laman web ini">
            Teks e-mel dihapuskan sebaik sahaja e-mel dihantar, atau dalam masa
            sehari jika gagal dihantar. Maklumat selebihnya, iaitu tujuan, masa
            dan sama ada ia berjaya dihantar, dihapuskan dalam tempoh 31 hari.
          </Pair>
          <Pair name="Rekod syarikat penghantar e-mel">
            <Fact name="mailKeeps" />.
          </Pair>
          <Pair name="Rekod penerbitan">
            Disimpan selama 90 hari selepas penerbitan selesai.
          </Pair>
          <Pair name="Cincangan untuk mengira percubaan">
            Kira-kira 15 minit.
          </Pair>
          <Pair name="Log tindakan">
            Disimpan tanpa tarikh tamat. Log ini masih menunjukkan masa anda log
            masuk dan menerbitkan fail, walaupun selepas rekod di atas tiada.
            Jika anda memadam nombor AS, nombor itu serta tindakan yang
            dilakukan terhadapnya kekal di dalamnya. Setelah akaun anda
            dihapuskan, log ini masih menyimpan tindakan dan masanya, tanpa
            nombor AS dan tanpa catatan, serta tidak lagi menunjukkan siapa
            pemilik akaun itu.
          </Pair>
          <Pair name="Log pelayan">
            Log laman web ini menyimpan setiap baris selama kira-kira 5 minggu,
            manakala log pangkalan datanya selama kira-kira 11 minggu. Kedua-dua
            log ini tidak mengandungi alamat e-mel, kata laluan atau alamat IP.
            Log tersebut mungkin mencatat 8 aksara yang disebut di atas, bandar
            atau poskod yang anda masukkan dua kali, serta nombor dalaman laman
            web ini bagi akaun, nombor AS dan fail.
          </Pair>
          <Pair name="Log dan kiraan lawatan perkhidmatan di hadapan laman web">
            <Fact name="proxyKeeps" />.
          </Pair>
          <Pair name="Sandaran">
            Setiap hari, laman web ini membuat sandaran bagi segala yang
            disimpannya dan mengekalkan 14 sandaran terkini. Data yang telah
            dihapuskan biasanya masih berada di dalamnya selama kira-kira 14
            hari lagi. Jika laman web ini perlu dipulihkan daripada sandaran,
            data yang dihapuskan selepas sandaran itu dibuat akan kembali.
          </Pair>
          <Pair name="E-mel antara anda dengan kami">
            Kekal dalam peti mel kami tanpa tarikh tamat sebagai rekod perkara
            yang dikemukakan dan jawapannya.
          </Pair>
          <Pair name="Jawapan daripada RIPEstat">
            Maklumat tentang nombor AS yang mengumumkan sesuatu blok alamat
            ialah maklumat awam. Ia disimpan tanpa tarikh tamat dan siapa yang
            bertanya tidak direkodkan.
          </Pair>
        </Pairs>
      ),
    },
    {
      id: "safe",
      heading: "Bagaimana data dilindungi",
      body: (
        <p>
          Setiap orang log masuk menggunakan pengesahan dua langkah. Kata
          laluan, kod pemulihan, kuki yang mengekalkan log masuk dan pautan
          dalam e-mel yang telah dihantar disimpan sebagai cincangan sahaja.
          Kunci rahsia aplikasi pengesah dan e-mel yang masih menunggu untuk
          dihantar pula disulitkan.
        </p>
      ),
    },
    {
      id: "ask",
      heading: "Apa yang boleh anda minta",
      body: (
        <>
          <p>
            Anda boleh meminta untuk melihat data anda, dan meminta supaya data
            itu dibetulkan, dihadkan penggunaannya atau dipadam. Anda juga boleh
            menarik balik persetujuan anda.
          </p>
          <p>
            Sebahagian besar perkara ini boleh anda lakukan sendiri. Anda boleh
            membetulkan lokasi, dan fail awam berubah apabila anda
            menerbitkannya semula. Jika anda memadam nombor AS, failnya
            serta-merta tidak lagi terbuka kepada awam. Bandar dan poskod yang
            tidak lagi digunakan juga boleh anda padam. Jika pentadbir
            menurunkan fail atau memadam nombor AS, hantar e-mel kepada kami. Di
            halaman akaun, anda boleh memadam keseluruhan akaun: akaun itu
            dihapuskan dengan segera dan tidak boleh dipulihkan. Sesetengah
            perkara kekal lebih lama, seperti fail yang diterbitkan, sandaran
            dan e-mel kami. Senarai di atas menyatakan tempohnya.
          </p>
          <p>
            Alamat e-mel tidak boleh ditukar di laman web ini. Untuk itu, atau
            bagi permintaan lain, hantar e-mel ke <MailAddress inText />. Anda
            akan menerima jawapan dalam tempoh 21 hari. Terlebih dahulu, kami
            akan memastikan bahawa akaun itu milik anda.
          </p>
          <p>Jika anda tidak dapat log masuk:</p>
          <Pairs>
            <Pair name="Anda terlupa kata laluan">
              Tetapkan semula kata laluan di halaman log masuk.
            </Pair>
            <Pair name="Anda kehilangan langkah kedua dan kod pemulihan">
              Hantar e-mel kepada kami. Pentadbir akan menetapkan semula
              pengesahan dua langkah anda selepas menyemak identiti anda.
            </Pair>
            <Pair name="Akaun anda digantung">
              Hantar e-mel kepada kami jika anda mahu akaun itu dipadam.
              Pentadbir akan memadamnya, dan selepas 30 hari berlalu ia akan
              dihapuskan.
            </Pair>
            <Pair name="Anda tidak menerima e-mel pengesahan atau tetapan semula kata laluan">
              Alamat anda mungkin berada dalam senarai sekatan syarikat
              penghantar e-mel, termasuk jika anda berhenti melanggan secara
              tidak sengaja atau menandai e-mel sebagai spam. Keadaan itu turut
              menyekat e-mel pengesahan dan tetapan semula kata laluan. Hantar
              e-mel ke <MailAddress inText /> untuk meminta supaya alamat itu
              dikeluarkan daripada senarai itu.
            </Pair>
          </Pairs>
        </>
      ),
    },
    {
      id: "cookie",
      heading: "Kuki",
      body: (
        <>
          <Pairs>
            <Pair name={<Data>geofeed_pg_session</Data>}>
              Mengekalkan status log masuk anda. Ia sah selama 2 hari.
            </Pair>
            <Pair name={<Data>ledger-strip-order</Data>}>
              Mengingati pilihan anda agar halaman Overview menyusun blok alamat
              anda mengikut lokasi. Kuki ini hanya ditetapkan apabila anda
              memilih susunan itu, sah selama 1 tahun dari lawatan terakhir anda
              ke halaman tersebut, dan dibuang apabila anda beralih semula.
            </Pair>
          </Pairs>
          <p>
            Pelayar anda juga mengingati paparan cerah atau gelap pilihan anda
            dan sama ada bar sisi dilipat. Sehingga anda menutup tab, pelayar
            anda turut mengingati entri terkini yang anda lihat dalam log
            tindakan di halaman Overview. Maklumat ini kekal pada peranti anda,
            walaupun selepas anda log keluar. Pada halaman yang boleh dibaca
            tanpa log masuk, laman web ini tidak menetapkan kuki. Perkhidmatan
            di hadapan laman web mungkin menetapkan kukinya sendiri, dan
            bahagian{" "}
            <TextLink href="#see">Siapa yang dapat melihatnya</TextLink>{" "}
            menyatakan bila hal itu berlaku.
          </p>
        </>
      ),
    },
    {
      id: "age",
      heading: "Bawah 18 tahun",
      body: (
        <p>Laman web ini hanya untuk mereka yang berumur 18 tahun ke atas.</p>
      ),
    },
    {
      id: "date",
      heading: "Perubahan",
      body: (
        <p>
          Tarikh di bahagian atas menunjukkan hari versi ini mula berkuat kuasa.
          Jika notis privasi ini berubah, tarikh itu turut dikemas kini dan
          pemilik akaun akan dimaklumkan.
        </p>
      ),
    },
  ],
});
