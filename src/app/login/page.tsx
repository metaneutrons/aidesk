import { safeReturnTo } from "../../domain/navigation";
import { renderLogin } from "./render-login";

// `next` and `sso` are read for links from before the sign-in moved in place; the sign-in takes them off the address.
// A failed sign-in through a provider comes back with `error` (set by the sign-in plugin).
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; sso?: string; error?: string }>;
}) {
  const { next, sso, error } = await searchParams;
  return renderLogin({
    returnTo: safeReturnTo(next),
    ssoFailed: sso === "failed" || error !== undefined,
  });
}
