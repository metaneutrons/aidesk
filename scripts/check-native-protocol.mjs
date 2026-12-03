import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const extension = "x-aidesk-native-protocol";
const methods = ["get", "post", "put", "patch", "delete"];

function indexOperations(document) {
  return new Map(
    Object.entries(document.paths).flatMap(([path, item]) =>
      methods.flatMap((method) =>
        item[method] ? [[item[method].operationId, { path, method, operation: item[method] }]] : [],
      ),
    ),
  );
}

export function checkNativeProtocol(baseline, candidate) {
  const prior = baseline[extension];
  const next = candidate[extension];
  if (!next) return ["The candidate is missing its native protocol declaration."];
  const errors = [];
  if (
    !Number.isSafeInteger(next.min) ||
    !Number.isSafeInteger(next.max) ||
    next.min < 1 ||
    next.max < next.min
  )
    errors.push("The native protocol range must contain positive integers in ascending order.");
  if (next.legacy !== 1 || next.header !== "X-AIdesk-Protocol") {
    errors.push("The native protocol header and the implicit legacy version must stay stable.");
  }

  const operations = indexOperations(candidate);
  const discovery = operations.get("operator.client_capabilities");
  if (
    discovery?.path !== "/client-capabilities" ||
    discovery?.method !== "get" ||
    discovery.operation.security?.length !== 0
  ) {
    errors.push("Native protocol discovery must remain available without authentication.");
  }
  const declared = Array.isArray(next.operations) ? new Set(next.operations) : new Set();
  if (!declared.has("device_pairing.redeem"))
    errors.push("Device pairing must negotiate the native protocol.");
  for (const id of declared) {
    const operation = operations.get(id)?.operation;
    if (
      !operation ||
      !operation.parameters?.some((parameter) => {
        const definition =
          parameter.$ref === "#/components/parameters/NativeProtocol"
            ? candidate.components?.parameters?.NativeProtocol
            : parameter;
        return (
          definition?.in === "header" &&
          definition.name === next.header &&
          definition.required === false
        );
      })
    ) {
      errors.push(`Native operation ${id} must exist and document the optional protocol header.`);
    }
  }

  if (prior) {
    if (next.min < prior.min || next.max < prior.max) {
      errors.push("Native protocol version numbers must not move backwards.");
    }
    const overlaps = next.min <= prior.max && prior.min <= next.max;
    if (overlaps) {
      const previousOperations = indexOperations(baseline);
      for (const id of prior.operations) {
        const previous = previousOperations.get(id);
        const current = operations.get(id);
        if (
          !declared.has(id) ||
          previous?.path !== current?.path ||
          previous?.method !== current?.method
        ) {
          errors.push(
            `Native operation ${id} changed identity or route while its protocol is still advertised.`,
          );
        }
      }
    }
  }
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const documents = process.argv.slice(2).map((file) => JSON.parse(readFileSync(file, "utf8")));
  const errors = checkNativeProtocol(...documents);
  if (errors.length) {
    for (const problem of errors) console.error(problem);
    process.exitCode = 1;
  } else {
    console.log(
      "The native protocol declaration and retained operation identities are compatible.",
    );
  }
}
