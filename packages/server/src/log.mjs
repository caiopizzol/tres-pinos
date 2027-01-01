// The owner's log of failures: one line on stderr, which `docker logs` shows. Only a ConnectorError's message is the
// connector's own words; any other can quote the account or the API's answer, so it leaves only its class and code,
// such as ECONNREFUSED or CERT_HAS_EXPIRED.
import { ConnectorError } from "@tres-pinos/api";

export function logFailure(label, error) {
  const code = /^[A-Z][A-Z0-9_]*$/.test(error?.code) ? ` ${error.code}` : "";
  const what =
    error instanceof ConnectorError
      ? error.message
      : `${error?.constructor?.name ?? typeof error}${code}`;
  console.error(`${label}: ${what}`);
}
