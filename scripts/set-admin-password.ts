// scripts/set-admin-password.ts
// Prompts for a password with echo disabled, hashes it with bcrypt, and
// prints the ADMIN_PASSWORD_HASH=... line to paste into .env.
//
// Security properties:
//   - password is never logged, never written to any file
//   - password is never accepted via CLI arguments (shell history)
//   - output is the .env line only; paste it manually
//
// Usage:
//   npx tsx scripts/set-admin-password.ts

import { createInterface } from "readline";
import bcrypt from "bcryptjs";

const BCRYPT_COST = 12;

function readPassword(): Promise<string> {
  return new Promise((resolve, reject) => {
    const rl = createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: process.stdin.isTTY,
    });

    process.stdout.write("New admin password: ");

    // Suppress echo by intercepting the internal write method.
    // Only suppress character echo — still let the newline through so the
    // terminal cursor advances to the next line after the user presses Enter.
    if (process.stdin.isTTY) {
      (rl as unknown as { _writeToOutput(s: string): void })._writeToOutput = function (s: string) {
        if (s === "\r\n" || s === "\n" || s === "\r") process.stdout.write("\n");
      };
    }

    rl.once("line", (line) => {
      rl.close();
      resolve(line);
    });

    rl.once("close", () => {
      // stdin closed before a line was received (e.g. piped empty input)
      reject(new Error("stdin closed before password was entered"));
    });
  });
}

const password = await readPassword();

if (!password || password.length === 0) {
  process.stderr.write("Error: password must not be empty.\n");
  process.exit(1);
}

process.stdout.write("Hashing… ");
const hash = await bcrypt.hash(password, BCRYPT_COST);
process.stdout.write("done.\n\n");

// Print only the .env line. The password is not referenced again after this point.
process.stdout.write(`ADMIN_PASSWORD_HASH=${hash}\n`);
