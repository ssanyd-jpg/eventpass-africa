import { describe, expect, it, afterEach } from "vitest";
import { buildApplePassJson, getApplePassCertificates, isApplePassConfigured, type ApplePassTicketData } from "./apple-pass";

const ENV_KEYS = [
  "APPLE_PASS_WWDR_CERT",
  "APPLE_PASS_SIGNER_CERT",
  "APPLE_PASS_SIGNER_KEY",
  "APPLE_PASS_SIGNER_KEY_PASSPHRASE",
  "APPLE_PASS_TYPE_IDENTIFIER",
  "APPLE_TEAM_IDENTIFIER",
] as const;
const ORIGINAL = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (ORIGINAL[key] === undefined) delete process.env[key];
    else process.env[key] = ORIGINAL[key];
  }
});

const BASE_DATA: ApplePassTicketData = {
  ticketId: "tkt_123",
  ticketCode: "CHAAP-ABC123",
  eventTitle: "Bongo Flava Night",
  eventVenue: "Mlimani City Grounds",
  eventCity: "Dar es Salaam",
  eventStartsAt: new Date("2026-12-05T18:00:00Z"),
  ticketTypeName: "VIP",
  holderName: "Asha Mwinyi",
  organizationName: "Chaap",
  passTypeIdentifier: "pass.africa.chaap.ticket",
  teamIdentifier: "ABCDE12345",
};

describe("buildApplePassJson", () => {
  it("encodes the bare ticket code as the barcode, never a rotating proof", () => {
    const json = buildApplePassJson(BASE_DATA);
    expect(json.barcodes).toEqual([
      { message: "CHAAP-ABC123", format: "PKBarcodeFormatQR", altText: "CHAAP-ABC123" },
    ]);
  });

  it("uses the ticket id as the serial number, and carries the Apple identifiers through unchanged", () => {
    const json = buildApplePassJson(BASE_DATA);
    expect(json.serialNumber).toBe("tkt_123");
    expect(json.passTypeIdentifier).toBe("pass.africa.chaap.ticket");
    expect(json.teamIdentifier).toBe("ABCDE12345");
    expect(json.organizationName).toBe("Chaap");
  });

  it("shows event, ticket type, venue/city and date on the front of the pass", () => {
    const json = buildApplePassJson(BASE_DATA);
    expect(json.eventTicket.primaryFields).toEqual([{ key: "event", label: "EVENT", value: "Bongo Flava Night" }]);
    expect(json.eventTicket.secondaryFields[0]).toEqual({ key: "type", label: "TICKET", value: "VIP" });
    expect(json.eventTicket.auxiliaryFields[0].value).toBe("Mlimani City Grounds, Dar es Salaam");
  });

  it("includes a holder field only when a holder name is known", () => {
    const withHolder = buildApplePassJson(BASE_DATA);
    expect(withHolder.eventTicket.secondaryFields).toContainEqual({ key: "holder", label: "HOLDER", value: "Asha Mwinyi" });

    const withoutHolder = buildApplePassJson({ ...BASE_DATA, holderName: null });
    expect(withoutHolder.eventTicket.secondaryFields).toHaveLength(1);
    expect(withoutHolder.eventTicket.secondaryFields.some((f) => f.key === "holder")).toBe(false);
  });
});

describe("getApplePassCertificates / isApplePassConfigured", () => {
  it("is null/false when no Apple cert material is set", () => {
    for (const key of ENV_KEYS) delete process.env[key];
    expect(getApplePassCertificates()).toBeNull();
    expect(isApplePassConfigured()).toBe(false);
  });

  it("is still false with certs but no Pass Type/Team identifier", () => {
    process.env.APPLE_PASS_WWDR_CERT = "wwdr";
    process.env.APPLE_PASS_SIGNER_CERT = "cert";
    process.env.APPLE_PASS_SIGNER_KEY = "key";
    delete process.env.APPLE_PASS_TYPE_IDENTIFIER;
    delete process.env.APPLE_TEAM_IDENTIFIER;
    expect(getApplePassCertificates()).not.toBeNull();
    expect(isApplePassConfigured()).toBe(false);
  });

  it("is true once every piece is set", () => {
    process.env.APPLE_PASS_WWDR_CERT = "wwdr";
    process.env.APPLE_PASS_SIGNER_CERT = "cert";
    process.env.APPLE_PASS_SIGNER_KEY = "key";
    process.env.APPLE_PASS_TYPE_IDENTIFIER = "pass.africa.chaap.ticket";
    process.env.APPLE_TEAM_IDENTIFIER = "ABCDE12345";
    expect(isApplePassConfigured()).toBe(true);
  });
});
