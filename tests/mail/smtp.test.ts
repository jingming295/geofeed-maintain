import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as netServer, type Socket } from "node:net";
import {
  createServer as tlsServer,
  createSecureContext,
  TLSSocket,
} from "node:tls";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createSmtpSender, readSmtpConfig } from "../../src/infra/mail/smtp";
const exec = promisify(execFile);

test("real local TLS SMTP adapter", { timeout: 45000 }, async (t) => {
  const directory = await mkdtemp("/tmp/opencode/identity-smtp-");
  try {
    await exec(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        join(directory, "key.pem"),
        "-out",
        join(directory, "cert.pem"),
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost,IP:127.0.0.1",
      ],
      { timeout: 10000 },
    );
    const key = await readFile(join(directory, "key.pem")),
      cert = await readFile(join(directory, "cert.pem"));
    const context = createSecureContext({ key, cert });
    async function fixture(
      mode: "tls" | "starttls" | "plaintext",
      callback: (port: number, messages: string[]) => Promise<void>,
    ) {
      const messages: string[] = [],
        sockets = new Set<Socket>();
      function protocol(socket: Socket, secure: boolean, greeting = true) {
        sockets.add(socket);
        socket.on("error", () => {});
        socket.on("close", () => sockets.delete(socket));
        let input = "",
          data = false,
          message = "";
        const onData = (chunk: Buffer) => {
          input += chunk.toString();
          let index: number;
          while ((index = input.indexOf("\r\n")) >= 0) {
            const line = input.slice(0, index);
            input = input.slice(index + 2);
            if (data) {
              if (line === ".") {
                messages.push(message);
                message = "";
                data = false;
                socket.write("250 queued\r\n");
              } else message += line + "\n";
            } else if (/^EHLO/.test(line))
              socket.write(
                `250-localhost\r\n${!secure && mode === "starttls" ? "250-STARTTLS\r\n" : ""}250 AUTH PLAIN\r\n`,
              );
            else if (line === "STARTTLS" && mode === "starttls" && !secure) {
              socket.removeListener("data", onData);
              socket.write("220 ready for TLS\r\n", () => {
                const tls = new TLSSocket(socket, {
                  isServer: true,
                  secureContext: context,
                });
                protocol(tls, true, false);
              });
              return;
            } else if (line.startsWith("AUTH PLAIN")) {
              assert.equal(secure, true);
              socket.write("235 authenticated\r\n");
            } else if (
              line.startsWith("MAIL FROM") ||
              line.startsWith("RCPT TO") ||
              line === "RSET"
            )
              socket.write("250 ok\r\n");
            else if (line === "DATA") {
              assert.equal(secure, true);
              data = true;
              socket.write("354 send data\r\n");
            } else if (line === "QUIT") socket.end("221 bye\r\n");
            else socket.write("500 unsupported\r\n");
          }
        };
        socket.on("data", onData);
        if (greeting) socket.write("220 localhost SMTP fixture\r\n");
      }
      const server =
        mode === "tls"
          ? tlsServer({ key, cert }, (socket) => protocol(socket, true))
          : netServer((socket) => protocol(socket, false));
      server.on("tlsClientError", () => {});
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      try {
        await callback(address.port, messages);
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve, reject) =>
          server.close((e) => (e ? reject(e) : resolve())),
        );
      }
    }
    const message = {
      to: "receiver@example.test",
      subject: "Local test only",
      text: "Local fixture bearer never sent externally",
      messageId: "<stable-fixture@identity.geofeed.invalid>",
    };
    for (const mode of ["tls", "starttls"] as const)
      await t.test(
        `${mode} verifies certificates and sends stable Message-ID`,
        async () => {
          await fixture(mode, async (port, messages) => {
            const config = {
              host: "127.0.0.1",
              port,
              mode,
              user: "fixture",
              password: "fixture-only",
              from: "sender@example.test",
            };
            await createSmtpSender(config, cert)(message);
            assert.equal(messages.length, 1);
            assert.match(
              messages[0],
              /Message-ID: <stable-fixture@identity.geofeed.invalid>/i,
            );
            assert.match(messages[0], /Local fixture bearer/);
            await assert.rejects(createSmtpSender(config)(message));
            assert.equal(messages.length, 1);
          });
        },
      );
    await t.test(
      "STARTTLS cannot silently downgrade to plaintext",
      async () => {
        await fixture("plaintext", async (port, messages) => {
          await assert.rejects(
            createSmtpSender(
              {
                host: "127.0.0.1",
                port,
                mode: "starttls",
                user: "fixture",
                password: "fixture-only",
                from: "sender@example.test",
              },
              cert,
            )(message),
          );
          assert.equal(messages.length, 0);
        });
      },
    );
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
    await rm(directory, { recursive: true, force: true });
  }
});
