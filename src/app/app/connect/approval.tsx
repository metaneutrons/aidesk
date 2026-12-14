"use client";

import { useState } from "react";

export function Approval({
  request,
  account,
  approve,
  cancel,
  failed,
}: {
  request: { state: string; challenge: string; deviceName: string };
  account: string;
  approve: string;
  cancel: string;
  failed: string;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  function finish(result: Record<string, string>) {
    window.location.assign(
      "postaingang://connect?" +
        new URLSearchParams({ state: request.state, ...result }).toString(),
    );
  }
  async function connect() {
    setBusy(true);
    setError(false);
    try {
      const response = await fetch("/app/connect/approve", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request, account }),
        redirect: "error",
      });
      if (!response.ok) throw new Error();
      const data: unknown = await response.json();
      if (!data || typeof data !== "object" || !("code" in data) || typeof data.code !== "string")
        throw new Error();
      const { code } = data;
      finish({ code });
    } catch {
      setBusy(false);
      setError(true);
    }
  }
  return (
    <div className="login-providers">
      {error && (
        <p role="alert" className="error">
          {failed}
        </p>
      )}
      <button
        className="primary"
        disabled={busy}
        onClick={() => {
          void connect();
        }}
      >
        {approve}
      </button>
      <button
        disabled={busy}
        onClick={() => {
          finish({ error: "cancelled" });
        }}
      >
        {cancel}
      </button>
    </div>
  );
}
