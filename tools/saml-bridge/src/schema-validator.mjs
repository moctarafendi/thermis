// XML schema validation for samlify, backed by libxml2-wasm (version pinned in package.json).
// samlify keeps ONE validator per process; importing this module installs it.
//
// - The SAML protocol schema (and the assertion, xmldsig and xenc schemas it imports, bundled in
//   ../schemas) is compiled once; every message is parsed, validated and disposed, so nothing
//   accumulates. (The validator samlify suggests, @authenio/samlify-node-xmllint, kept ~1.8 MB per
//   call: see README.)
// - The only resources libxml2 can open are those bundled schemas, served from memory, so a message
//   cannot pull in a local file or a URL through an external entity or DTD.
import { readFileSync } from "node:fs";
import samlify from "samlify";
import { XmlBufferInputProvider, XmlDocument, XsdValidator, xmlRegisterInputProvider } from "libxml2-wasm";

const SCHEMA_BASE = "file:///thermis-saml-schemas/";
const SCHEMA_FILES = ["saml-schema-protocol-2.0.xsd", "saml-schema-assertion-2.0.xsd", "xmldsig-core-schema.xsd", "xenc-schema.xsd"];
export const MAX_MESSAGE_BYTES = 256 * 1024;

const files = Object.fromEntries(
  SCHEMA_FILES.map((f) => [`${SCHEMA_BASE}${f}`, readFileSync(new URL(`../schemas/${f}`, import.meta.url))]),
);
xmlRegisterInputProvider(new XmlBufferInputProvider(files));
const protocolUrl = `${SCHEMA_BASE}saml-schema-protocol-2.0.xsd`;
const validator = XsdValidator.fromDoc(XmlDocument.fromBuffer(files[protocolUrl], { url: protocolUrl }));

/** Resolves when `xml` is a schema-valid SAML protocol message; rejects otherwise (samlify's contract). */
export async function validateSamlSchema(xml) {
  if (Buffer.byteLength(String(xml)) > MAX_MESSAGE_BYTES) throw new Error("ERR_EXCEPTION_VALIDATE_XML: message too large");
  let doc;
  try {
    doc = XmlDocument.fromString(String(xml));
    validator.validate(doc);
    return "SUCCESS_VALIDATE_XML";
  } catch (err) {
    throw new Error(`ERR_EXCEPTION_VALIDATE_XML: ${String(err?.message ?? err).slice(0, 300)}`);
  } finally {
    doc?.dispose();
  }
}

samlify.setSchemaValidator({ validate: validateSamlSchema });
