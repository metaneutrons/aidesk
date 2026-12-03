-- Better Auth encrypts OAuth access and refresh tokens, but persists ID tokens as plaintext.
-- The application does not need them after sign-in. Clearing them also removes legacy copies
-- so key rotation does not classify plaintext JWTs as unreadable ciphertext.
UPDATE "auth_account" SET "id_token" = NULL WHERE "id_token" IS NOT NULL;
