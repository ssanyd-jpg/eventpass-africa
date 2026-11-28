import { PKPass } from "passkit-generator";
import { formatDateTime } from "@/lib/format";

// Minimal placeholder pass art — a single black pixel, stretched by Wallet
// to fill the icon/logo slot. Apple requires at least icon.png in the
// bundle; shipping this 1x1 placeholder means the pass actually builds and
// signs with zero design assets on hand, not that it looks good. Swap for
// real Chaap (or per-organizer, once white-labeling reaches this feature)
// branding before this goes in front of real attendees.
const PLACEHOLDER_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64"
);

export interface ApplePassTicketData {
  ticketId: string;
  ticketCode: string;
  eventTitle: string;
  eventVenue: string;
  eventCity: string;
  eventStartsAt: Date;
  ticketTypeName: string;
  holderName: string | null;
  organizationName: string;
  // Apple-issued, not ours to default — see getApplePassCertificates below.
  passTypeIdentifier: string;
  teamIdentifier: string;
}

export interface ApplePassCertificates {
  wwdr: Buffer | string;
  signerCert: Buffer | string;
  signerKey: Buffer | string;
  signerKeyPassphrase?: string;
}

// Four pieces of Apple-issued material this codebase can never generate —
// they come from enrolling the business in the Apple Developer Program and
// requesting a Pass Type ID certificate (see DEPLOYMENT.md). Missing is the
// expected state until that's done; callers use this (or
// isApplePassConfigured below) to hide the "Add to Apple Wallet" button
// rather than route attendees into a 500.
export function getApplePassCertificates(): ApplePassCertificates | null {
  const wwdr = process.env.APPLE_PASS_WWDR_CERT;
  const signerCert = process.env.APPLE_PASS_SIGNER_CERT;
  const signerKey = process.env.APPLE_PASS_SIGNER_KEY;
  if (!wwdr || !signerCert || !signerKey) return null;
  return {
    wwdr,
    signerCert,
    signerKey,
    signerKeyPassphrase: process.env.APPLE_PASS_SIGNER_KEY_PASSPHRASE || undefined,
  };
}

export function isApplePassConfigured(): boolean {
  return (
    getApplePassCertificates() !== null &&
    !!process.env.APPLE_PASS_TYPE_IDENTIFIER &&
    !!process.env.APPLE_TEAM_IDENTIFIER
  );
}

// Pure — no certs, no I/O, no passkit-generator calls — builds the exact
// Apple PassKit pass.json object. Split out from signApplePass() so this
// half is unit-testable without real Apple certificates (apple-pass.test.ts).
//
// barcodes always carries the bare ticket code, never a rotating proof —
// same reasoning as the emailed/PDF QR (see TicketQr.tsx's header comment).
// This pass is downloaded once and never updated afterward (Apple push
// updates need the full PassKit Web Service — deliberately not built here,
// see the plan's Phase 3), so a proof that goes stale in 45s would make the
// pass unscannable almost immediately after download.
export function buildApplePassJson(data: ApplePassTicketData) {
  return {
    formatVersion: 1,
    passTypeIdentifier: data.passTypeIdentifier,
    teamIdentifier: data.teamIdentifier,
    serialNumber: data.ticketId,
    organizationName: data.organizationName,
    description: `${data.eventTitle} ticket`,
    backgroundColor: "rgb(13,13,13)",
    foregroundColor: "rgb(242,242,242)",
    labelColor: "rgb(150,150,150)",
    barcodes: [{ message: data.ticketCode, format: "PKBarcodeFormatQR", altText: data.ticketCode }],
    eventTicket: {
      headerFields: [{ key: "code", label: "CODE", value: data.ticketCode, textAlignment: "PKTextAlignmentRight" }],
      primaryFields: [{ key: "event", label: "EVENT", value: data.eventTitle }],
      secondaryFields: [
        { key: "type", label: "TICKET", value: data.ticketTypeName },
        ...(data.holderName ? [{ key: "holder", label: "HOLDER", value: data.holderName }] : []),
      ],
      auxiliaryFields: [
        { key: "venue", label: "VENUE", value: `${data.eventVenue}, ${data.eventCity}` },
        { key: "date", label: "DATE", value: formatDateTime(data.eventStartsAt) },
      ],
      backFields: [
        {
          key: "help",
          label: "Need help?",
          value:
            "Show this pass, or the ticket code above, at the gate. This pass doesn't update after download — check the Chaap app for live status.",
        },
      ],
    },
  };
}

// Builds and signs the .pkpass bundle. Throws if certificates don't check
// out — callers check isApplePassConfigured() first (see the route), so
// this never silently hands back an unsigned or malformed pass.
export async function signApplePass(data: ApplePassTicketData, certificates: ApplePassCertificates): Promise<Buffer> {
  const pass = new PKPass(
    {
      "pass.json": Buffer.from(JSON.stringify(buildApplePassJson(data))),
      "icon.png": PLACEHOLDER_PNG,
      "icon@2x.png": PLACEHOLDER_PNG,
      "logo.png": PLACEHOLDER_PNG,
    },
    certificates
  );
  return pass.getAsBuffer();
}
