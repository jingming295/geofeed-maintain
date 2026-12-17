import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as netServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSecureContext,
  createServer as tlsServer,
  TLSSocket,
} from "node:tls";
import { promisify } from "node:util";

/*
 * A real SMTP gateway on the loopback for the tests: encrypted from the first
 * byte or by STARTTLS, with its own certificate, and a script that says where
 * it refuses, falls silent or hangs up. It writes down who logged in, what it
 * accepted and how often it was contacted, so a test can also prove that it
 * never was.
 */

/** A certificate for localhost and 127.0.0.1, and the file a child process can trust. */
export type TestCertificate = {
  key: Buffer;
  cert: Buffer;
  file: string;
  remove(): Promise<void>;
};

export async function testCertificate(): Promise<TestCertificate> {
  const directory = await mkdtemp(join(tmpdir(), "geofeed-smtp-"));
  const key = join(directory, "key.pem");
  const file = join(directory, "cert.pem");
  await promisify(execFile)(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-keyout",
      key,
      "-out",
      file,
      "-days",
      "1",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { timeout: 10_000 },
  );
  return {
    key: await readFile(key),
    cert: await readFile(file),
    file,
    remove: () => rm(directory, { recursive: true, force: true }),
  };
}

export type GatewayStep =
  | "greeting"
  | "ehlo"
  | "starttls"
  | "handshake"
  | "auth"
  | "mail"
  | "rcpt"
  | "data"
  | "end";

export type GatewayScript = {
  /** What it answers at a step instead of the usual; `null` is silence. */
  reply?: Partial<Record<GatewayStep, string | null>>;
  /** Hangs up at this step instead of answering. */
  drop?: GatewayStep;
  /** Keeps its answer to this step going forever, one line at a time. */
  drip?: "ehlo" | "end";
  /** Extra lines of its EHLO answer, such as `PIPELINING`. */
  offers?: string[];
  /** What its EHLO leaves out. */
  withholds?: ("AUTH" | "STARTTLS")[];
};

export type TestGateway = {
  host: string;
  port: number;
  /** How it behaves from the next connection on. */
  script: GatewayScript;
  /** Connections so far, encrypted or not: zero means never contacted. */
  connections: number;
  /** Every command it heard before the connection was encrypted. */
  inTheClear: string[];
  logins: { user: string; password: string }[];
  /** Envelope and content of every message it accepted. */
  messages: { from: string; to: string; content: string }[];
  close(): Promise<void>;
};

export async function startGateway(
  mode: "tls" | "starttls",
  certificate: Pick<TestCertificate, "key" | "cert">,
  {
    script = {},
    host = "127.0.0.1",
  }: { script?: GatewayScript; host?: string } = {},
): Promise<TestGateway> {
  const secureContext = createSecureContext({
    key: certificate.key,
    cert: certificate.cert,
  });
  const sockets = new Set<Socket>();
  const timers = new Set<NodeJS.Timeout>();

  function protocol(
    socket: Socket,
    script: GatewayScript,
    encrypted: boolean,
    greet: boolean,
  ) {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    // The scripted answer, silence or hang-up at a step, or the usual answer.
    // True when the session goes on as usual.
    const answer = (step: GatewayStep, usual: string): boolean => {
      if (script.drop === step) {
        socket.destroy();
        return false;
      }
      const reply = script.reply?.[step];
      if (reply === null) return false;
      socket.write(`${reply ?? usual}\r\n`);
      return reply === undefined || /^[23]/.test(reply);
    };
    const drip = (line: string) => {
      socket.write(`${line}\r\n`);
      const timer = setInterval(() => socket.write(`${line}\r\n`), 2000);
      timers.add(timer);
      socket.on("close", () => clearInterval(timer));
    };
    let input = "";
    let content: string[] | null = null;
    let from = "";
    let to = "";
    const onData = (chunk: Buffer) => {
      input += chunk.toString();
      let end: number;
      while ((end = input.indexOf("\r\n")) >= 0) {
        const line = input.slice(0, end);
        input = input.slice(end + 2);
        if (content) {
          if (line !== ".") {
            // The client doubles a leading dot (RFC 5321, 4.5.2).
            content.push(line.replace(/^\./, ""));
            continue;
          }
          const message = { from, to, content: content.join("\n") };
          content = null;
          if (script.drip === "end") drip("250-still thinking");
          else if (answer("end", "250 queued")) gateway.messages.push(message);
          continue;
        }
        if (!encrypted) gateway.inTheClear.push(line);
        if (/^EHLO /.test(line)) {
          if (script.drip === "ehlo") {
            drip("250-still thinking");
            continue;
          }
          const offers = [
            ...(mode === "starttls" && !encrypted ? ["STARTTLS"] : []),
            "AUTH PLAIN LOGIN",
            ...(script.offers ?? []),
          ].filter(
            (offer) =>
              !script.withholds?.some((word) => offer.startsWith(word)),
          );
          answer(
            "ehlo",
            ["localhost", ...offers]
              .map((text, i) => `250${i < offers.length ? "-" : " "}${text}`)
              .join("\r\n"),
          );
        } else if (line === "STARTTLS" && mode === "starttls" && !encrypted) {
          if (script.withholds?.includes("STARTTLS")) {
            socket.write("502 not here\r\n");
            continue;
          }
          if (!answer("starttls", "220 go ahead")) continue;
          socket.removeListener("data", onData);
          if (script.drop === "handshake") socket.destroy();
          else if (script.reply?.handshake !== null)
            protocol(
              new TLSSocket(socket, { isServer: true, secureContext }),
              script,
              true,
              false,
            );
          return;
        } else if (/^AUTH PLAIN /.test(line)) {
          if (script.withholds?.includes("AUTH")) {
            socket.write("503 no login here\r\n");
            continue;
          }
          const [, user, password] = Buffer.from(line.slice(11), "base64")
            .toString("utf8")
            .split("\0");
          gateway.logins.push({ user, password });
          answer("auth", "235 welcome");
        } else if (/^MAIL FROM:/.test(line)) {
          from = /<(.*?)>/.exec(line)?.[1] ?? "";
          answer("mail", "250 ok");
        } else if (/^RCPT TO:/.test(line)) {
          to = /<(.*?)>/.exec(line)?.[1] ?? "";
          answer("rcpt", "250 ok");
        } else if (line === "DATA") {
          if (answer("data", "354 go on")) content = [];
        } else if (line === "QUIT") socket.end("221 bye\r\n");
        else socket.write("500 what?\r\n");
      }
    };
    socket.on("data", onData);
    if (greet) answer("greeting", "220 test gateway");
  }

  const server: Server =
    mode === "tls"
      ? tlsServer({ key: certificate.key, cert: certificate.cert }, (socket) =>
          protocol(socket, gateway.script, true, true),
        )
      : netServer((socket) => protocol(socket, gateway.script, false, true));
  server.on("connection", (socket: Socket) => {
    gateway.connections += 1;
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("tlsClientError", () => {});
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("The test gateway has no port.");
  const gateway: TestGateway = {
    host,
    port: address.port,
    script,
    connections: 0,
    inTheClear: [],
    logins: [],
    messages: [],
    close: () => {
      for (const timer of timers) clearInterval(timer);
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
  return gateway;
}
