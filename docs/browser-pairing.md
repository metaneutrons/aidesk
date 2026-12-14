# Browser sign-in for Apple devices

Use this flow both to add a server and to renew access for the same server and account.
The app creates independent random 32-byte state and verifier values, base64url without padding.
Keep the verifier in memory. Open the original HTTPS server at `/app/connect` with
`state`, `deviceName` and `challenge` (base64url of SHA-256 of the ASCII verifier).

The browser signs in if needed. Only explicit confirmation by the displayed account creates
a five-minute approval. The callback is fixed to `postaingang://connect` with the original
state and either `code` or `error=cancelled`. Ignore unsolicited callbacks. Check the target
and state before redeeming on the original HTTPS server.

Send `code`, `deviceName` and `codeVerifier` to `POST /api/v1/pairings/redeem` without
cookies or authorization. A browser approval cannot be redeemed as a manual code.
Manual and QR connections omit the verifier. On renewal retain the existing connection
until server identity and account match and the new credential has been saved.
