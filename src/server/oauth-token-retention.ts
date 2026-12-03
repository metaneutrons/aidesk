/**
 * Better Auth's `encryptOAuthTokens` protects access and refresh tokens, but not ID tokens.
 * The application does not retain ID tokens after identity has been established.
 */
export function discardOAuthIdToken<T extends { idToken?: string | null | undefined }>(
  account: T,
): Omit<T, "idToken"> & {
  idToken: null;
} {
  return { ...account, idToken: null };
}
