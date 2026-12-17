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
    // Only the address is echoed; the password and its hash stay in the
    // environment and the database.
    console.log(
      [
        `Created platform administrator ${result.email}; the email needs no verification.`,
        "Next: sign in, set up two-step verification, then open Settings and fill in the email settings. Sign-up and password reset emails wait until then.",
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
