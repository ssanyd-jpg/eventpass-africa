import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import {
  isTicketRotationConfigured,
  deriveTicketSecret,
  currentRotatingProof,
  verifyRotatingProof,
  parseScannedTicketCode,
  ROTATING_QR_REFRESH_MS,
} from "./ticket-rotation";

const ORIGINAL_SECRET = process.env.TICKET_QR_ROTATION_SECRET;

afterEach(() => {
  vi.useRealTimers();
  if (ORIGINAL_SECRET === undefined) delete process.env.TICKET_QR_ROTATION_SECRET;
  else process.env.TICKET_QR_ROTATION_SECRET = ORIGINAL_SECRET;
});

describe("isTicketRotationConfigured", () => {
  it("is false when TICKET_QR_ROTATION_SECRET is unset", () => {
    delete process.env.TICKET_QR_ROTATION_SECRET;
    expect(isTicketRotationConfigured()).toBe(false);
  });

  it("is true once TICKET_QR_ROTATION_SECRET is set", () => {
    process.env.TICKET_QR_ROTATION_SECRET = "test-secret";
    expect(isTicketRotationConfigured()).toBe(true);
  });
});

describe("deriveTicketSecret", () => {
  it("throws when TICKET_QR_ROTATION_SECRET is unset", async () => {
    delete process.env.TICKET_QR_ROTATION_SECRET;
    await expect(deriveTicketSecret("ticket-1")).rejects.toThrow(/not set/i);
  });

  it("derives different secrets for different tickets", async () => {
    process.env.TICKET_QR_ROTATION_SECRET = "test-secret";
    const a = await deriveTicketSecret("ticket-a");
    const b = await deriveTicketSecret("ticket-b");
    expect(a).not.toBe(b);
  });

  it("is deterministic for the same ticket id", async () => {
    process.env.TICKET_QR_ROTATION_SECRET = "test-secret";
    const a = await deriveTicketSecret("ticket-a");
    const b = await deriveTicketSecret("ticket-a");
    expect(a).toBe(b);
  });
});

describe("currentRotatingProof / verifyRotatingProof", () => {
  beforeEach(() => {
    process.env.TICKET_QR_ROTATION_SECRET = "test-secret";
  });

  it("round-trips: a freshly computed proof verifies immediately", async () => {
    const secret = await deriveTicketSecret("ticket-1");
    const proof = await currentRotatingProof(secret);
    expect(await verifyRotatingProof(secret, proof)).toBe(true);
  });

  it("rejects a wrong proof outright", async () => {
    const secret = await deriveTicketSecret("ticket-1");
    expect(await verifyRotatingProof(secret, "not-the-right-proof")).toBe(false);
  });

  it("different tickets never produce the same proof for the same window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const secretA = await deriveTicketSecret("ticket-a");
    const secretB = await deriveTicketSecret("ticket-b");
    const proofA = await currentRotatingProof(secretA);
    const proofB = await currentRotatingProof(secretB);
    expect(proofA).not.toBe(proofB);
  });

  it("still verifies one window later (tolerance)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const secret = await deriveTicketSecret("ticket-1");
    const proof = await currentRotatingProof(secret);

    vi.setSystemTime(new Date(ROTATING_QR_REFRESH_MS));
    expect(await verifyRotatingProof(secret, proof)).toBe(true);
  });

  it("no longer verifies two windows later (outside tolerance)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(0));
    const secret = await deriveTicketSecret("ticket-1");
    const proof = await currentRotatingProof(secret);

    vi.setSystemTime(new Date(ROTATING_QR_REFRESH_MS * 2 + 1));
    expect(await verifyRotatingProof(secret, proof)).toBe(false);
  });
});

describe("parseScannedTicketCode", () => {
  it("returns the code unchanged with a null proof when there's no colon", () => {
    expect(parseScannedTicketCode("ABCDE-12345")).toEqual({ code: "ABCDE-12345", proof: null });
  });

  it("splits on the first colon into code and proof", () => {
    expect(parseScannedTicketCode("ABCDE-12345:a1b2c3d4")).toEqual({ code: "ABCDE-12345", proof: "a1b2c3d4" });
  });
});
