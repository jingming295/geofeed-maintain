import {
  BootstrapFailure,
  runBootstrapAdmin,
} from "../src/infra/db/bootstrap-admin";
import { postgresErrorMessage } from "../src/infra/db/config";

async function main() {
  try {
    const result = await runBootstrapAdmin(process.env);
    if (result.status === "already-initialized") {
      console.log(
        "Platform administrator bootstrap is already complete; no account was created, reset or promoted.",
      );
      return;
    }
    // Only the address is echoed; the password, hash, token and ciphertext stay
    // in the environment, the database and the encrypted outbox row.
    console.log(
      [
        `Created pending platform administrator ${result.email}.`,
        "Next: run the mail worker to deliver the verification email, then verify the email and sign in to set up TOTP or a Passkey.",
        "Remove IDENTITY_BOOTSTRAP_EMAIL and IDENTITY_BOOTSTRAP_PASSWORD from the deployment configuration and from any running container environment.",
      ].join("\n"),
    );
  } catch (error) {
    console.error(
      error instanceof BootstrapFailure
        ? error.message
        : postgresErrorMessage(error),
    );
    process.exitCode = 1;
  }
}

void main();
