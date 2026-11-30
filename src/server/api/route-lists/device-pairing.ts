import { z } from "zod";
import {
  cancelDevicePairing,
  createDevicePairing,
  listPairedDevices,
  redeemDevicePairing,
  revokePairedDevice,
} from "../../device-pairing";
import type { Route } from "../route-types";

const isoDate = z.iso.datetime();
const deviceName = z.string().trim().min(1).max(100);
const redeemInput = z.object({ code: z.string().max(64), deviceName });
const pairedDevice = z.object({
  id: z.uuid(),
  name: z.string(),
  createdAt: isoDate,
  lastUsedAt: isoDate.nullable(),
  revokedAt: isoDate.nullable(),
});

export const DevicePairingRoutes: Route[] = [
  {
    id: "device_pairing.create",
    mcp: { not: "Device pairing is started from the signed-in browser" },
    method: "POST",
    path: "/pairings",
    tag: "Device pairing",
    summary: "Create a short-lived, one-use code for an Apple device",
    access: "human",
    response: z.object({
      code: z.string(),
      serverOrigin: z.url(),
      expiresAt: isoDate,
      pairingId: z.uuid(),
      operator: z.object({ id: z.string(), name: z.string(), email: z.email() }),
    }),
    status: 201,
    headers: { "Cache-Control": "private, no-store" },
    run: ({ principal }) => createDevicePairing(principal),
  },
  {
    id: "device_pairing.cancel",
    mcp: { not: "Pairing challenges are managed by people" },
    method: "DELETE",
    path: "/pairings/{pairingId}",
    tag: "Device pairing",
    summary: "Cancel an unused device pairing code",
    access: "human",
    response: z.object({ cancelled: z.boolean() }),
    headers: { "Cache-Control": "private, no-store" },
    run: ({ principal, params }) => cancelDevicePairing(principal, params.pairingId ?? ""),
  },
  {
    id: "device_pairing.redeem",
    mcp: { not: "Device pairing is an interactive client flow" },
    method: "POST",
    path: "/pairings/redeem",
    public: true,
    rateLimited: true,
    tag: "Device pairing",
    summary: "Redeem a one-use code and receive a human-bound device bearer",
    access: "any",
    body: redeemInput,
    response: z.object({
      device: z.object({ id: z.uuid(), name: deviceName, createdAt: isoDate }),
      serverOrigin: z.url(),
      operator: z.object({ id: z.string(), name: z.string(), email: z.email() }),
      token: z.string(),
    }),
    status: 201,
    headers: { "Cache-Control": "private, no-store" },
    run: ({ input, request }) => redeemDevicePairing(input, request),
  },
  {
    id: "device_pairing.list",
    mcp: { not: "Paired devices are managed by people" },
    method: "GET",
    path: "/me/paired-devices",
    tag: "Device pairing",
    summary: "List the paired devices of the signed-in operator without their credentials",
    access: "human",
    response: z.array(pairedDevice),
    run: ({ principal }) => listPairedDevices(principal),
  },
  {
    id: "device_pairing.revoke",
    mcp: { not: "Paired devices are managed by people" },
    method: "DELETE",
    path: "/me/paired-devices/{deviceId}",
    tag: "Device pairing",
    summary: "Revoke one paired device without affecting other pairings",
    access: "human",
    response: z.object({ revoked: z.boolean() }),
    run: ({ principal, params }) => revokePairedDevice(principal, params.deviceId ?? ""),
  },
];
