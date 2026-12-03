import assert from "node:assert/strict";
import test from "node:test";
import { checkNativeProtocol } from "./check-native-protocol.mjs";

const header = { name: "X-AIdesk-Protocol", in: "header", required: false };
const contract = () => ({
  "x-aidesk-native-protocol": {
    min: 1,
    max: 1,
    legacy: 1,
    header: header.name,
    operations: ["device_pairing.redeem", "tickets.get"],
  },
  paths: {
    "/client-capabilities": { get: { operationId: "operator.client_capabilities", security: [] } },
    "/pairings/redeem": { post: { operationId: "device_pairing.redeem", parameters: [header] } },
    "/tickets/{ticketId}": { get: { operationId: "tickets.get", parameters: [header] } },
  },
});

test("adds negotiation without requiring a header from existing clients", () => {
  const candidate = contract();
  assert.deepEqual(checkNativeProtocol({}, candidate), []);
  assert.deepEqual(checkNativeProtocol(contract(), candidate), []);
  assert.ok(checkNativeProtocol({}, { paths: {} }).length);
});

test("rejects a removed native operation while its version is still advertised", () => {
  const candidate = contract();
  candidate["x-aidesk-native-protocol"].operations = ["device_pairing.redeem"];
  assert.match(checkNativeProtocol(contract(), candidate).join(), /tickets.get/);
  candidate["x-aidesk-native-protocol"].min = 2;
  candidate["x-aidesk-native-protocol"].max = 2;
  assert.deepEqual(checkNativeProtocol(contract(), candidate), []);
});

test("rejects protected discovery and a mandatory protocol header", () => {
  const candidate = contract();
  candidate.paths["/client-capabilities"].get.security = [{ bearer: [] }];
  candidate.paths["/pairings/redeem"].post.parameters = [{ ...header, required: true }];
  assert.equal(checkNativeProtocol(contract(), candidate).length, 2);
});
