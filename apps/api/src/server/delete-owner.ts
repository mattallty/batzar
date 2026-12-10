import { logServerEvent } from "../request-log.ts";
import { ConfigurationError, readConfig } from "./config.ts";
import { deleteOwnerByEmail } from "./operator.ts";

// Deletes the account of an Owner who asked by email (#109, ADR-0027), on the server, with the
// server's environment: `node src/server/delete-owner.ts <address>` (apps/api/README.md). The log
// names the account by its identifier, never by the address.

const email = process.argv[2];
if (email === undefined || !email.includes("@") || process.argv.length !== 3) {
  logServerEvent({ event: "operator_usage", pid: process.pid, usage: "delete-owner <address>" });
  process.exit(64); // EX_USAGE
}
let config;
try {
  config = readConfig(process.env);
} catch (error) {
  if (!(error instanceof ConfigurationError)) {
    throw error;
  }
  logServerEvent({ event: "configuration_invalid", pid: process.pid, variables: error.variables });
  process.exit(78); // EX_CONFIG
}
const deleted = await deleteOwnerByEmail(config, email);
if (deleted === "owner_not_found") {
  logServerEvent({ event: "account_not_found", pid: process.pid });
  process.exit(1);
}
