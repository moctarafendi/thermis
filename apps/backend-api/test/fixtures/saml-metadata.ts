// SP metadata documents for tests. The certificate is a placeholder: the API only counts certificates,
// the SAML bridge verifies signatures with them.
const CERT = "MIIBszCCAVmgAwIBAgIUThermisTestOnlyCertificateBase64AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export function spMetadata({
  entityId = "https://sp.example.com/saml",
  acs = [{ url: "https://sp.example.com/saml/acs", binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST", index: 0, isDefault: false }],
  signingCert = true,
  authnRequestsSigned = true,
  wantAssertionsSigned = true,
}: {
  entityId?: string;
  acs?: { url: string; binding?: string; index?: number; isDefault?: boolean }[];
  signingCert?: boolean;
  authnRequestsSigned?: boolean;
  wantAssertionsSigned?: boolean;
} = {}): string {
  const key = signingCert
    ? `<md:KeyDescriptor use="signing"><ds:KeyInfo xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:X509Data><ds:X509Certificate>${CERT}</ds:X509Certificate></ds:X509Data></ds:KeyInfo></md:KeyDescriptor>`
    : "";
  const services = acs
    .map(
      (a, i) =>
        `<md:AssertionConsumerService Binding="${a.binding ?? "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"}" Location="${a.url}" index="${a.index ?? i}"${a.isDefault ? ' isDefault="true"' : ""}/>`,
    )
    .join("");
  return (
    `<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="${entityId}">` +
    `<md:SPSSODescriptor AuthnRequestsSigned="${authnRequestsSigned}" WantAssertionsSigned="${wantAssertionsSigned}" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">` +
    `${key}<md:NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</md:NameIDFormat>${services}` +
    `</md:SPSSODescriptor></md:EntityDescriptor>`
  );
}
