// Reads the company's NFS-e from the national system's distribution (ADN): every document in which the company
// appears as issuer, recipient or intermediary, in the order the system numbered them (the NSU). The company's
// e-CNPJ authenticates each request (mutual TLS); there is no token.
// https://www.gov.br/nfse/pt-br/biblioteca/documentacao-tecnica
import { X509Certificate } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { ConnectorError } from "@tres-pinos/api";
import { ACCESS_KEY, MAX_BYTES, NfseError, readNfse } from "@tres-pinos/nfse";

export const API_URL = "https://adn.nfse.gov.br/contribuintes";

// A CNPJ: 14 characters, with letters since August 2026.
export const CNPJ = /^[0-9A-Z]{14}$/;

// The company's CNPJ, which an e-CNPJ's subject name carries after a colon ("CN=EMPRESA LTDA:00000000000191").
export function certificateCnpj(cert) {
  const cnpj = /^CN=.*:([0-9A-Z]{14})$/m.exec(new X509Certificate(cert).subject)?.[1];
  if (!cnpj) throw new Error("The certificate is not an e-CNPJ");
  return cnpj;
}

// A request the ADN answered with an error status, or with something that isn't JSON. It carries only the status.
export class AdnError extends ConnectorError {
  constructor(status, problem) {
    super(`ADN request failed (HTTP ${status}${problem ? `, ${problem}` : ""})`);
    this.status = status;
  }
}

// A document of a batch that can't be read, which its NSU names.
export class DocumentError extends ConnectorError {
  constructor(problem, nsu, reason) {
    super(`The ADN returned ${problem} at NSU ${nsu}${reason ? `: ${reason}` : ""}`);
    this.nsu = nsu;
  }
}

// A gzip file in base64 as text. Bounded, so a small archive can't unpack into gigabytes; strict, so a broken byte
// fails instead of turning into a different character.
export const unzip = (base64) =>
  new TextDecoder("utf-8", { fatal: true }).decode(
    gunzipSync(Buffer.from(base64, "base64"), { maxOutputLength: MAX_BYTES }),
  );

const isNsu = (value) => Number.isSafeInteger(value) && value >= 0;
const isName = (value) => typeof value === "string" && /^[A-Z_]+$/.test(value);

// One document of a batch. An NFS-e is read in full. Any other document, such as a cancellation event, keeps
// only what the ADN says about it, so a kind this connector doesn't read never stops the listing.
function document(record) {
  const { NSU: nsu, TipoDocumento: type, ChaveAcesso: accessKey = null } = record;
  if (!isName(type) || !(accessKey === null || ACCESS_KEY.test(accessKey)))
    throw new DocumentError("an invalid document", nsu);
  if (type !== "NFSE") {
    const eventType = record.TipoEvento ?? null;
    if (!(eventType === null || isName(eventType)))
      throw new DocumentError("an invalid document", nsu);
    return { nsu, type, eventType, accessKey };
  }
  let xml;
  try {
    xml = unzip(record.ArquivoXml);
  } catch {
    throw new DocumentError("an unreadable file", nsu);
  }
  let nfse;
  try {
    nfse = readNfse(xml);
  } catch (error) {
    const reason = error instanceof NfseError ? error.message : undefined;
    throw new DocumentError("an unreadable NFS-e", nsu, reason);
  }
  if (nfse.accessKey !== accessKey) throw new DocumentError("a different access key", nsu);
  return { nsu, type, ...nfse };
}

// The ADN answers a request without cnpjConsulta with 400 REJEICAO, so every request names the company.
export function adnClient(fetch, cnpj) {
  if (!CNPJ.test(cnpj)) throw new Error("cnpj is not a CNPJ");
  return {
    fetch,

    // The next batch, of up to 50 documents, after `afterNsu`. `done` means there are none yet. A batch ends before a
    // document that can't be read, and the next one, which starts at it, fails with its NSU: so it is never skipped
    // in silence, and the documents before it still come.
    async listDocuments(afterNsu) {
      if (!isNsu(afterNsu)) throw new ConnectorError("afterNsu is not an NSU");
      const res = await fetch(`${API_URL}/DFe/${afterNsu}?lote=true&cnpjConsulta=${cnpj}`, {
        headers: { Accept: "application/json" },
      });
      let body;
      try {
        body = JSON.parse(res.text);
      } catch {
        throw new AdnError(res.status, "not JSON");
      }
      if (res.status === 404 && body?.StatusProcessamento === "NENHUM_DOCUMENTO_LOCALIZADO")
        return { documents: [], lastNsu: afterNsu, done: true };
      if (res.status !== 200) throw new AdnError(res.status);
      if (
        body?.StatusProcessamento !== "DOCUMENTOS_LOCALIZADOS" ||
        !Array.isArray(body.LoteDFe) ||
        !body.LoteDFe.length
      )
        throw new ConnectorError("The ADN returned no documents");
      const nsus = body.LoteDFe.map((record) => record?.NSU);
      if (!nsus.every((nsu) => isNsu(nsu) && nsu > afterNsu))
        throw new ConnectorError("The ADN returned an invalid NSU");
      if (new Set(nsus).size !== nsus.length)
        throw new ConnectorError("The ADN returned an NSU twice");
      const documents = [];
      for (const record of body.LoteDFe.toSorted((a, b) => a.NSU - b.NSU)) {
        try {
          documents.push(document(record));
        } catch (error) {
          if (!documents.length) throw error;
          break;
        }
      }
      return { documents, lastNsu: documents.at(-1).nsu, done: false };
    },
  };
}
