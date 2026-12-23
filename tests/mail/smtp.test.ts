import assert from "node:assert/strict";
import { createServer as netServer, type Server, type Socket } from "node:net";
import { createServer as tlsServer } from "node:tls";
import test from "node:test";
import {
  createSmtpSender,
  readSmtpConfig,
  SmtpFailure,
  type SmtpConfig,
} from "../../src/infra/mail/smtp";
import { startGateway, testCertificate, type GatewayScript } from "./gateway";

const from = "sender@example.test";
const to = "receiver@example.test";
const password = "fixture-only-password";
const message = {
  to,
  subject: "Local test only",
  text: "Local fixture bearer never sent externally",
  messageId: "<stable-fixture@identity.geofeed.invalid>",
};
// Every refusal the scripts below make carries this, so a test can tell the
// gateway's words from the site's own.
const gatewayWords = "gateway-said-this";

const configFor = (
  mode: SmtpConfig["mode"],
  port: number,
  host = "127.0.0.1",
): SmtpConfig => ({ host, port, mode, user: "fixture", password, from });

/** Sends one email and answers its typed failure, or "sent". */
async function outcome(
  config: SmtpConfig,
  ca: Buffer | undefined,
  recipient = to,
): Promise<string> {
  try {
    await createSmtpSender(config, ca)({ ...message, to: recipient });
    return "sent";
  } catch (error) {
    assert.ok(error instanceof SmtpFailure, String(error));
    // Whatever this error reaches may be logged.
    const everything = `${error.stack} ${JSON.stringify(error)} ${String(error.cause)}`;
    assert.ok(!everything.includes(gatewayWords), everything);
    assert.ok(!everything.includes(password), everything);
    assert.ok(!everything.includes(message.text), everything);
    return `${error.kind}, ${error.fault}`;
  }
}

/** A server that is no mail server, for the time of one callback. */
async function listening<T>(
  server: Server,
  callback: (port: number) => Promise<T>,
): Promise<T> {
  const sockets = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    return await callback(address.port);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("real local TLS SMTP adapter", { timeout: 60_000 }, async (t) => {
  const certificate = await testCertificate();
  const { cert } = certificate;
  try {
    for (const mode of ["tls", "starttls"] as const)
      await t.test(
        `${mode} verifies certificates, logs in and sends a stable Message-ID`,
        async () => {
          const gateway = await startGateway(mode, certificate);
          try {
            const config = configFor(mode, gateway.port);
            await createSmtpSender(config, cert)(message);
            assert.deepEqual(gateway.logins, [{ user: "fixture", password }]);
            assert.equal(gateway.messages.length, 1);
            assert.equal(gateway.messages[0].from, from);
            assert.equal(gateway.messages[0].to, to);
            assert.match(
              gateway.messages[0].content,
              /Message-ID: <stable-fixture@identity.geofeed.invalid>/i,
            );
            assert.match(gateway.messages[0].content, /Local fixture bearer/);
            // Without the test's CA the certificate is nobody's: no login.
            assert.equal(
              await outcome(config, undefined),
              "encryption, gateway",
            );
            assert.equal(gateway.logins.length, 1);
            assert.equal(gateway.messages.length, 1);
            // Only the greeting's answer and the upgrade are ever in the clear.
            for (const line of gateway.inTheClear)
              assert.match(line, /^(EHLO .*|STARTTLS)$/);
          } finally {
            await gateway.close();
          }
        },
      );

    await t.test(
      "STARTTLS cannot silently downgrade to plaintext",
      async () => {
        for (const script of [
          { withholds: ["STARTTLS"] },
          { reply: { starttls: `454 ${gatewayWords}` } },
        ] satisfies GatewayScript[]) {
          const gateway = await startGateway("starttls", certificate, {
            script,
          });
          try {
            assert.equal(
              await outcome(configFor("starttls", gateway.port), cert),
              "encryption, gateway",
            );
            assert.deepEqual(gateway.logins, []);
            assert.deepEqual(gateway.messages, []);
            for (const line of gateway.inTheClear)
              assert.match(line, /^(EHLO .*|STARTTLS)$/);
          } finally {
            await gateway.close();
          }
        }
      },
    );

    // Each failure as a real gateway makes it, in both modes: the class the
    // Settings page has words for, and whether the next email would fail too.
    const refused = (code: string, words = "") =>
      `${code} ${gatewayWords} ${words}`.trim();
    const pipelined = { offers: ["PIPELINING"] };
    const scripted: [string, GatewayScript, string][] = [
      ["everything pipelined", pipelined, "sent"],
      [
        "greeting refused",
        { reply: { greeting: refused("554") } },
        "rejected, gateway",
      ],
      [
        "greeting says busy",
        { reply: { greeting: refused("421") } },
        "rejected, gateway",
      ],
      [
        "greeting of another protocol",
        { reply: { greeting: `HTTP/1.1 400 ${gatewayWords}` } },
        "unreachable, gateway",
      ],
      ["no greeting", { reply: { greeting: null } }, "unreachable, gateway"],
      ["hangs up at once", { drop: "greeting" }, "unreachable, gateway"],
      [
        "EHLO refused",
        { reply: { ehlo: refused("550") } },
        "rejected, gateway",
      ],
      [
        "EHLO says busy",
        { reply: { ehlo: refused("421") } },
        "rejected, gateway",
      ],
      ["hangs up at EHLO", { drop: "ehlo" }, "unreachable, gateway"],
      [
        "login refused",
        { reply: { auth: refused("535", "5.7.8") } },
        "login, gateway",
      ],
      [
        "login refused, naming the sender",
        { reply: { auth: refused("535", `<${from}>`) } },
        "login, gateway",
      ],
      ["no login offered", { withholds: ["AUTH"] }, "login, gateway"],
      ["hangs up at the login", { drop: "auth" }, "unreachable, gateway"],
      [
        "sender refused",
        { reply: { mail: refused("553") } },
        "sender, gateway",
      ],
      [
        "sender refused for now",
        { reply: { mail: refused("451") } },
        "sender, gateway",
      ],
      [
        "sender refused, pipelined",
        {
          ...pipelined,
          reply: {
            mail: refused("553"),
            rcpt: refused("503"),
            data: refused("503"),
          },
        },
        "sender, gateway",
      ],
      ["hangs up at the sender", { drop: "mail" }, "unreachable, gateway"],
      [
        "recipient refused",
        { reply: { rcpt: refused("550", `<${to}>: unknown`) } },
        "recipient, mail",
      ],
      [
        "recipient refused, unnamed",
        { reply: { rcpt: refused("450", "try later") } },
        "recipient, mail",
      ],
      [
        "recipient refused, pipelined",
        {
          ...pipelined,
          reply: { rcpt: refused("550"), data: refused("554") },
        },
        "recipient, mail",
      ],
      // Postfix makes its sender check here.
      [
        "sender refused at the recipient",
        {
          reply: {
            rcpt: refused("553", `5.7.1 <${from}>: Sender address rejected`),
          },
        },
        "sender, gateway",
      ],
      [
        "recipient refused, naming both",
        { reply: { rcpt: refused("550", `<${to}> from <${from}>`) } },
        "recipient, mail",
      ],
      [
        "recipient refused, naming a longer address",
        { reply: { rcpt: refused("550", `not-a-${from}`) } },
        "recipient, mail",
      ],
      ["hangs up at the recipient", { drop: "rcpt" }, "unreachable, gateway"],
      [
        "content refused before it is sent",
        { reply: { data: refused("554") } },
        "rejected, mail",
      ],
      ["hangs up before the content", { drop: "data" }, "unreachable, gateway"],
      ["content refused", { reply: { end: refused("554") } }, "rejected, mail"],
      [
        "content refused for now",
        { reply: { end: refused("451") } },
        "rejected, mail",
      ],
      [
        "content refused, goodbye",
        { reply: { end: refused("421") } },
        "rejected, mail",
      ],
      [
        "sender refused after the content",
        { reply: { end: refused("554", `not verified: ${from}`) } },
        "sender, gateway",
      ],
      // From here on the email may have arrived: never "nothing was sent".
      ["no answer to the content", { reply: { end: null } }, "unknown, mail"],
      ["hangs up after the content", { drop: "end" }, "unknown, mail"],
      ["never done with the content", { drip: "end" }, "unknown, mail"],
      // A gateway that keeps talking is cut off at 30 seconds.
      ["never done with EHLO", { drip: "ehlo" }, "unreachable, gateway"],
    ];
    const upgrades: [string, GatewayScript, string][] = [
      ["hangs up at STARTTLS", { drop: "starttls" }, "unreachable, gateway"],
      [
        "hangs up in the handshake",
        { drop: "handshake" },
        "unreachable, gateway",
      ],
      [
        "silent in the handshake",
        { reply: { handshake: null } },
        "encryption, gateway",
      ],
    ];
    await t.test("names every failure by class, in 30 seconds", async () => {
      const cases = (["tls", "starttls"] as const).flatMap((mode) =>
        [...scripted, ...(mode === "starttls" ? upgrades : [])].map(
          ([name, script, expected]) => ({ mode, name, script, expected }),
        ),
      );
      // All at once: some of them only end when a timeout does.
      const started = Date.now();
      const actual = await Promise.all(
        cases.map(async ({ mode, name, script }) => {
          const gateway = await startGateway(mode, certificate, { script });
          try {
            return [
              `${mode}: ${name}`,
              await outcome(configFor(mode, gateway.port), cert),
            ];
          } finally {
            await gateway.close();
          }
        }),
      );
      assert.ok(Date.now() - started < 34_000, "the page waits 35 seconds");
      assert.deepEqual(
        Object.fromEntries(actual),
        Object.fromEntries(
          cases.map(({ mode, name, expected }) => [
            `${mode}: ${name}`,
            expected,
          ]),
        ),
      );
    });

    // Both pass the site's own address rule, but nodemailer reads neither as an
    // address: it stops before it contacts the gateway.
    await t.test("tells an unreadable sender from a recipient", async () => {
      const gateway = await startGateway("tls", certificate);
      const config = configFor("tls", gateway.port);
      try {
        assert.equal(
          await outcome({ ...config, from: ".sender@example.test" }, cert),
          "sender, gateway",
        );
        assert.equal(
          await outcome(config, cert, "receiver@mail..example.test"),
          "recipient, mail",
        );
        assert.deepEqual(gateway.logins, []);
        assert.equal(await outcome(config, cert), "sent");
      } finally {
        await gateway.close();
      }
    });

    await t.test("names what is wrong with the connection itself", async () => {
      const silent = () => netServer(() => {});
      const [wrongName, tls11, crossed, crossedBack, speechless, closed, dns] =
        await Promise.all([
          // The certificate is for 127.0.0.1, not for its neighbour.
          startGateway("tls", certificate, { host: "127.0.0.2" }).then(
            async (gateway) => {
              const config = configFor("tls", gateway.port, gateway.host);
              const result = await outcome(config, cert);
              assert.deepEqual(gateway.logins, []);
              await gateway.close();
              return result;
            },
          ),
          listening(
            tlsServer({
              key: certificate.key,
              cert,
              minVersion: "TLSv1",
              maxVersion: "TLSv1.1",
              ciphers: "DEFAULT:@SECLEVEL=0",
            }).on("tlsClientError", () => {}),
            (port) => outcome(configFor("tls", port), cert),
          ),
          // Each mode on the other one's port.
          startGateway("starttls", certificate).then(async (gateway) => {
            const result = await outcome(configFor("tls", gateway.port), cert);
            await gateway.close();
            return result;
          }),
          startGateway("tls", certificate).then(async (gateway) => {
            const result = await outcome(
              configFor("starttls", gateway.port),
              cert,
            );
            await gateway.close();
            return result;
          }),
          listening(silent(), (port) => outcome(configFor("tls", port), cert)),
          // Nothing listens on a port that was just given back.
          listening(silent(), async (port) => port).then((port) =>
            outcome(configFor("tls", port), cert),
          ),
          outcome(configFor("tls", 465, "no-such-host.invalid"), cert),
        ]);
      assert.deepEqual(
        { wrongName, tls11, crossed, crossedBack, speechless, closed, dns },
        {
          wrongName: "encryption, gateway",
          tls11: "encryption, gateway",
          crossed: "encryption, gateway",
          crossedBack: "unreachable, gateway",
          speechless: "unreachable, gateway",
          closed: "unreachable, gateway",
          dns: "unreachable, gateway",
        },
      );
    });

    await t.test(
      "missing/contradictory SMTP configuration fails closed",
      () => {
        assert.throws(() => readSmtpConfig({}));
        const env = {
          IDENTITY_SMTP_HOST: "localhost",
          IDENTITY_SMTP_MODE: "starttls",
          IDENTITY_SMTP_USER: "fixture",
          IDENTITY_SMTP_PASSWORD: "fixture",
          IDENTITY_SMTP_FROM: "sender@example.test",
        };
        assert.equal(readSmtpConfig(env).port, 587);
        assert.throws(() =>
          readSmtpConfig({ ...env, IDENTITY_SMTP_PORT: "465" }),
        );
        assert.throws(() =>
          readSmtpConfig({ ...env, IDENTITY_SMTP_PASSWORD: "" }),
        );
      },
    );
  } finally {
    await certificate.remove();
  }
});
