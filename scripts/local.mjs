import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { access, cp, lstat, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import nextEnv from "@next/env";

const { loadEnvConfig } = nextEnv;

const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const envFile = path.join(projectRoot, ".env.local");
const placeholderSecret = "change-me-please-32-chars-minimum";
const envFileNames = [
  ".env.local",
  ".env.development.local",
  ".env.development",
  ".env.production.local",
  ".env.production",
  ".env",
];
const envOverrideKeys = [
  "NODE_ENV",
  "SESSION_SECRET",
  "DATA_DIR",
  "RIPE_TIMEOUT_MS",
  "RIPE_MAX_RETRY",
  "RIPE_SOURCE_APP",
  "HOSTNAME",
  "PORT",
];

function hasValue(value) {
  return value !== undefined && value !== "";
}

function clearEmptyEnvOverrides() {
  for (const key of envOverrideKeys) {
    if (process.env[key] === "") delete process.env[key];
  }
}

function validSecret(secret) {
  return Boolean(secret && secret.length >= 32 && secret !== placeholderSecret);
}

function dotenvValue(value) {
  // JSON quoting protects #/spaces; escaping $ prevents dotenv-expand substitution.
  return JSON.stringify(value).replaceAll("$", "\\$");
}

function isWithinDirectory(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

async function containsSymlink(parent, candidate) {
  const relative = path.relative(parent, candidate);
  if (
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return true;
  }

  let current = parent;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if ((await lstat(current)).isSymbolicLink()) return true;
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
      throw error;
    }
  }
  return false;
}

function assertLocalDataPaths(dataDirValue) {
  const projectDataDir = path.resolve(projectRoot, "data");
  const dataDir = path.resolve(projectRoot, dataDirValue ?? "data");

  if (!isWithinDirectory(projectDataDir, dataDir)) {
    throw new Error(
      `Local DATA_DIR must stay under ${projectDataDir}; refusing to use an external/production data directory.`,
    );
  }
}

async function assertLocalDataPathsAreNotLinked(dataDirValue) {
  const projectDataDir = path.resolve(projectRoot, "data");
  const dataDir = path.resolve(projectRoot, dataDirValue ?? "data");

  if (
    (await containsSymlink(projectRoot, projectDataDir)) ||
    (await containsSymlink(projectDataDir, dataDir))
  ) {
    throw new Error(
      "Local data paths cannot contain symlinks/junctions. Keep local data in this project's data/ directory to avoid writing to external or production data.",
    );
  }
}

async function hasEnvFile(names = envFileNames) {
  for (const name of names) {
    try {
      await access(path.join(projectRoot, name));
      return true;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return false;
}

async function setupLocal() {
  clearEmptyEnvOverrides();

  if (
    hasValue(process.env.SESSION_SECRET) &&
    !validSecret(process.env.SESSION_SECRET)
  ) {
    throw new Error(
      "Configured SESSION_SECRET is invalid. Set it to at least 32 random characters; the existing environment was not changed.",
    );
  }
  if (
    await hasEnvFile([
      ".env.development.local",
      ".env.development",
      ".env.production.local",
      ".env.production",
      ".env",
    ])
  ) {
    throw new Error(
      "A non-local environment file is present. Move local settings to .env.local or remove the development/production env files before local setup.",
    );
  }

  const hasLocalEnv = await access(envFile)
    .then(() => true)
    .catch((error) => {
      if (error?.code === "ENOENT") return false;
      throw error;
    });

  if (hasLocalEnv) {
    // Use Next's parser so `export KEY=...` and `$VARIABLE` syntax match runtime behavior.
    const loaded = loadEnvConfig(projectRoot, true);
    const localEnv = loaded.loadedEnvFiles.find(
      (file) => path.basename(file.path) === ".env.local",
    );
    const localSecret =
      process.env.SESSION_SECRET ?? localEnv?.env.SESSION_SECRET;

    if (!validSecret(localSecret)) {
      throw new Error(
        ".env.local exists but has no valid SESSION_SECRET. Set it there; the existing file was not changed.",
      );
    }
    assertLocalDataPaths(process.env.DATA_DIR);
    await assertLocalDataPathsAreNotLinked(process.env.DATA_DIR);
    console.log("[local] .env.local already exists; leaving it unchanged.");
    return;
  }

  // Do not use inherited or production data paths when bootstrapping local development.
  assertLocalDataPaths(process.env.DATA_DIR);
  await assertLocalDataPathsAreNotLinked(process.env.DATA_DIR);

  const dataDir = path.join(projectRoot, "data").replaceAll("\\", "/");
  const contents = [
    "# Generated by npm run setup:local. Do not commit this file.",
    `SESSION_SECRET=${randomBytes(48).toString("base64")}`,
    `DATA_DIR=${dotenvValue(dataDir)}`,
    "HOSTNAME=127.0.0.1",
    "PORT=3000",
    "",
  ].join("\n");

  await mkdir(path.join(projectRoot, "data"), { recursive: true });
  await writeFile(envFile, contents, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  console.log(
    "[local] Created .env.local with a random session secret and local data paths.",
  );
}

async function copyIfPresent(source, destination) {
  try {
    await access(source);
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(source, destination, { recursive: true, force: true });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

async function startDev() {
  clearEmptyEnvOverrides();
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "NODE_ENV=production is set in the current environment. Unset it before `npm run dev`; Next.js sets the correct development mode itself.",
    );
  }

  await setupLocal();

  const loaded = loadEnvConfig(projectRoot, true);
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "NODE_ENV=production is set in the local env file. Remove it before `npm run dev`; Next.js sets the correct development mode itself.",
    );
  }

  const localEnv = loaded.loadedEnvFiles.find(
    (file) => path.basename(file.path) === ".env.local",
  );
  // Ignore an OS-provided HOSTNAME (common on Linux); preserve an explicit local .env.local value.
  process.env.HOSTNAME = localEnv?.env.HOSTNAME || "127.0.0.1";

  const nextCli = path.join(
    projectRoot,
    "node_modules",
    "next",
    "dist",
    "bin",
    "next",
  );
  const child = spawn(
    process.execPath,
    [nextCli, "dev", ...process.argv.slice(3)],
    {
      cwd: projectRoot,
      env: process.env,
      stdio: "inherit",
    },
  );

  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.once(signal, () => child.kill(signal));
    }
  });

  process.exitCode = exitCode;
}

async function startStandalone() {
  const standaloneDir = path.join(projectRoot, ".next", "standalone");
  const serverFile = path.join(standaloneDir, "server.js");

  try {
    await access(serverFile);
  } catch {
    throw new Error(
      "Production build not found. Run `npm run build` before `npm start`.",
    );
  }

  clearEmptyEnvOverrides();
  const shellNodeEnv = process.env.NODE_ENV;
  const shellSessionSecret = process.env.SESSION_SECRET;
  const shellHasRuntimeConfig = [
    "DATA_DIR",
    "RIPE_TIMEOUT_MS",
    "RIPE_MAX_RETRY",
    "RIPE_SOURCE_APP",
  ].some((key) => hasValue(process.env[key]));
  loadEnvConfig(projectRoot, false);
  let hasLocalEnv = await access(envFile)
    .then(() => true)
    .catch((error) => {
      if (error?.code === "ENOENT") return false;
      throw error;
    });

  if (!validSecret(process.env.SESSION_SECRET)) {
    if (shellSessionSecret !== undefined) {
      throw new Error(
        "Configured SESSION_SECRET is invalid. Set it to at least 32 random characters; local setup did not override it.",
      );
    }
    if (
      shellNodeEnv === "production" ||
      shellHasRuntimeConfig ||
      (await hasEnvFile())
    ) {
      throw new Error(
        "SESSION_SECRET is missing or invalid in the configured environment. Set it in your environment file; for a new local setup, run `npm run setup:local`.",
      );
    }

    await setupLocal();
    loadEnvConfig(projectRoot, false, console, true);

    if (!validSecret(process.env.SESSION_SECRET)) {
      throw new Error(
        "SESSION_SECRET is still missing. Run `npm run setup:local` and check .env.local.",
      );
    }

    hasLocalEnv = await access(envFile)
      .then(() => true)
      .catch((error) => {
        if (error?.code === "ENOENT") return false;
        throw error;
      });
  }

  const hasProductionEnv = await hasEnvFile([
    ".env.production.local",
    ".env.production",
    ".env",
  ]);
  if (hasLocalEnv && (shellNodeEnv === "production" || hasProductionEnv)) {
    throw new Error(
      ".env.local and production environment files are both present. Remove the local file or launch through Docker/systemd so local values cannot shadow production settings.",
    );
  }

  if (
    !hasLocalEnv &&
    !hasProductionEnv &&
    shellNodeEnv !== "production" &&
    (shellSessionSecret !== undefined || shellHasRuntimeConfig)
  ) {
    throw new Error(
      "Shell runtime settings are present without a local or production env file. Move them to .env.local, or set NODE_ENV=production for an explicit production start.",
    );
  }

  const localMode =
    shellNodeEnv !== "production" && hasLocalEnv && !hasProductionEnv;
  const dataDir = path.resolve(projectRoot, process.env.DATA_DIR ?? "data");
  if (localMode) {
    assertLocalDataPaths(dataDir);
    await assertLocalDataPathsAreNotLinked(dataDir);
  }

  process.env.NODE_ENV = "production";
  process.env.DATA_DIR = dataDir;
  if (localMode) {
    // HOSTNAME is commonly injected by Linux/container environments; keep local start loopback-only.
    process.env.HOSTNAME = "127.0.0.1";
  } else {
    process.env.HOSTNAME ||= "127.0.0.1";
  }
  process.env.PORT ||= "3000";

  await copyIfPresent(
    path.join(projectRoot, ".next", "static"),
    path.join(standaloneDir, ".next", "static"),
  );
  await copyIfPresent(
    path.join(projectRoot, "public"),
    path.join(standaloneDir, "public"),
  );

  console.log(
    `[local] Starting standalone server at http://${process.env.HOSTNAME}:${process.env.PORT}`,
  );
  const child = spawn(process.execPath, ["server.js"], {
    cwd: standaloneDir,
    env: process.env,
    stdio: "inherit",
  });

  const exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)));
    for (const signal of ["SIGINT", "SIGTERM"]) {
      process.once(signal, () => child.kill(signal));
    }
  });

  process.exitCode = exitCode;
}

try {
  const command = process.argv[2];
  if (command === "setup") await setupLocal();
  else if (command === "dev") await startDev();
  else if (command === "start") await startStandalone();
  else throw new Error("Usage: node scripts/local.mjs <setup|dev|start>");
} catch (error) {
  console.error(`[local] ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
}
