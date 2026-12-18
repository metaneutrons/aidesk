import { z } from "zod";
import {
  listOperatorPushDevices,
  listOperatorPushDevicesForOwner,
  operatorPushDeviceOut,
  operatorPushRegistration,
  registerOperatorPushDevice,
  revokeOperatorPushDevice,
  revokeOperatorPushDeviceForOwner,
} from "../../operator-push";
import {
  getOperatorPushSetup,
  operatorPushSetupInput,
  setOperatorPushSetup,
} from "../../operator-push-config";
import { operatorPushSetupOut } from "../../../domain/operator-push-setup";
import type { Route } from "../route-types";

const deviceList = z.array(operatorPushDeviceOut);
const revoked = z.object({ revoked: z.boolean() });

export const OperatorPushRoutes: Route[] = [
  {
    id: "operator.push_config_get",
    method: "GET",
    path: "/operator-push/config",
    tag: "Workspace",
    summary:
      "Read the installation's effective APNs push relay selection without returning a secret",
    access: "owner",
    mcp: { not: "Push delivery is configured in the owner web interface" },
    response: operatorPushSetupOut,
    headers: { "Cache-Control": "private, no-store" },
    run: ({ principal }) => getOperatorPushSetup(principal),
  },
  {
    id: "operator.push_config_set",
    method: "PUT",
    path: "/operator-push/config",
    tag: "Workspace",
    summary:
      "Select no APNs relay, the hosted relay, a custom relay, or the deployment's environment settings; only the owner",
    access: "owner",
    mcp: { not: "Push delivery is configured in the owner web interface" },
    body: operatorPushSetupInput,
    response: operatorPushSetupOut,
    headers: { "Cache-Control": "private, no-store" },
    run: ({ principal, input }) => setOperatorPushSetup(principal, input),
  },
  {
    id: "operator.push_devices_list",
    method: "GET",
    path: "/me/push-devices",
    tag: "Operator workspace",
    summary: "List this human's push installations without returning provider credentials",
    access: "human",
    mcp: { not: "Per-device push registration is managed by the human client" },
    response: deviceList,
    headers: { "Cache-Control": "private, no-store" },
    run: ({ principal }) => listOperatorPushDevices(principal),
  },
  {
    id: "operator.push_devices_register",
    method: "POST",
    path: "/me/push-devices",
    tag: "Operator workspace",
    summary: "Register or refresh this browser or paired Apple or Android device's push endpoint",
    access: "human",
    mcp: { not: "Per-device push registration is managed by the human client" },
    body: operatorPushRegistration,
    response: operatorPushDeviceOut,
    status: 201,
    headers: { "Cache-Control": "private, no-store" },
    run: ({ principal, input }) => registerOperatorPushDevice(principal, input),
  },
  {
    id: "operator.push_devices_revoke",
    method: "DELETE",
    path: "/me/push-devices/{deviceId}",
    tag: "Operator workspace",
    summary: "Revoke one of this human's push installations",
    access: "human",
    mcp: { not: "Per-device push registration is managed by the human client" },
    response: revoked,
    headers: { "Cache-Control": "private, no-store" },
    run: ({ principal, params }) => revokeOperatorPushDevice(principal, params.deviceId ?? ""),
  },
  {
    id: "operator.push_devices_owner_list",
    method: "GET",
    path: "/operators/{operatorId}/push-devices",
    tag: "Operators",
    summary: "List a human's push installations for owner-managed revocation",
    access: "owner",
    mcp: { not: "Push credentials and device management belong to the owner" },
    response: deviceList,
    headers: { "Cache-Control": "private, no-store" },
    run: ({ principal, params }) =>
      listOperatorPushDevicesForOwner(principal, params.operatorId ?? ""),
  },
  {
    id: "operator.push_devices_owner_revoke",
    method: "DELETE",
    path: "/operators/{operatorId}/push-devices/{deviceId}",
    tag: "Operators",
    summary: "Revoke one of a human's push installations as the workspace owner",
    access: "owner",
    mcp: { not: "Push credentials and device management belong to the owner" },
    response: revoked,
    headers: { "Cache-Control": "private, no-store" },
    run: ({ principal, params }) =>
      revokeOperatorPushDeviceForOwner(principal, params.operatorId ?? "", params.deviceId ?? ""),
  },
];
