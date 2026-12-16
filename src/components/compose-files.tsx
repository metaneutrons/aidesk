"use client";
import { useEffect, useRef, useState } from "react";
import { Paperclip, X } from "lucide-react";
import { useTranslations, useLocale } from "next-intl";
import { attachmentRefusal } from "../domain/attachments";
import {
  type ComposeFile,
  composeFileBytes,
  composeFileCount,
} from "../domain/compose-attachments";
import styles from "./compose-files.module.css";

function read(file: File): Promise<ComposeFile> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reader.onabort = () => {
      reject(new Error("read_failed"));
    };
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("read_failed"));
        return;
      }
      resolve({
        filename: file.name,
        contentType: file.type || "application/octet-stream",
        base64: reader.result.split(",")[1] ?? "",
      });
    };
    reader.readAsDataURL(file);
  });
}
function size(file: ComposeFile) {
  return (
    (file.base64.length * 3) / 4 -
    (file.base64.endsWith("==") ? 2 : file.base64.endsWith("=") ? 1 : 0)
  );
}

export function ComposeFiles({
  files,
  change,
  disabled,
  busy,
  setBusy,
}: {
  files: ComposeFile[];
  change: (files: ComposeFile[]) => void;
  disabled: boolean;
  busy: boolean;
  setBusy: (value: boolean) => void;
}) {
  const t = useTranslations();
  const locale = useLocale();
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState("");
  const latest = useRef({ files, change });
  const running = useRef(false);
  useEffect(() => {
    latest.current = { files, change };
  });
  useEffect(
    () => () => {
      if (running.current) {
        running.current = false;
        setBusy(false);
      }
    },
    [setBusy],
  );
  useEffect(() => {
    const picker = input.current;
    const form = picker?.form;
    if (!picker || !form) return;
    async function add(items: File[]) {
      if (!items.length || disabled || running.current) return;
      setError("");
      if (
        files.length + items.length > composeFileCount ||
        files.reduce((sum, f) => sum + size(f), 0) + items.reduce((sum, f) => sum + f.size, 0) >
          composeFileBytes
      ) {
        setError(t("composeFileLimit"));
        return;
      }
      if (
        items.some(
          (f, i) =>
            !f.size ||
            attachmentRefusal({ filename: f.name, contentType: f.type, size: f.size }, i, {
              maxCount: composeFileCount,
              maxBytes: composeFileBytes,
            }),
        )
      ) {
        setError(t("composeFileInvalid"));
        return;
      }
      const active = () => running.current;
      running.current = true;
      setBusy(true);
      try {
        const added = await Promise.all(items.map(read));
        if (!active()) return;
        if (
          latest.current.files.length !== files.length ||
          files.some((f, i) => {
            const current = latest.current.files[i];
            return (
              current?.filename !== f.filename ||
              current.contentType !== f.contentType ||
              current.base64 !== f.base64
            );
          })
        )
          throw new Error("changed");
        latest.current.change([...files, ...added]);
      } catch {
        if (active()) setError(t("composeFileInvalid"));
      } finally {
        if (active()) {
          running.current = false;
          setBusy(false);
        }
      }
    }
    function choose() {
      void add(Array.from(picker?.files ?? []));
      if (picker) picker.value = "";
    }
    function transfer(event: DragEvent | ClipboardEvent) {
      const data = "clipboardData" in event ? event.clipboardData : event.dataTransfer;
      if (!data?.types.includes("Files")) return;
      event.preventDefault();
      if (event.type !== "dragover") void add(Array.from(data.files));
    }
    picker.addEventListener("change", choose);
    form.addEventListener("dragover", transfer);
    form.addEventListener("drop", transfer);
    form.addEventListener("paste", transfer);
    return () => {
      picker.removeEventListener("change", choose);
      form.removeEventListener("dragover", transfer);
      form.removeEventListener("drop", transfer);
      form.removeEventListener("paste", transfer);
    };
  }, [files, disabled, setBusy, t]);
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  return (
    <div className={styles.row} aria-busy={busy}>
      <input hidden multiple type="file" ref={input} />
      <button
        className="secondary"
        type="button"
        disabled={disabled || busy || files.length >= composeFileCount}
        onClick={() => input.current?.click()}
        title={t("composeFileLimit")}
      >
        <Paperclip size={16} />
        {t("attachments")}
        {busy ? " …" : ""}
      </button>
      {files.map((file, i) => (
        <span key={i} className={styles.file}>
          <bdi title={file.filename}>{file.filename}</bdi>
          <small>
            {size(file) < 1024
              ? format.format(size(file)) + " B"
              : format.format(size(file) / 1024) + " KiB"}
          </small>
          <button
            type="button"
            disabled={disabled || busy}
            className="icon-button"
            aria-label={t("removeFile", { filename: file.filename })}
            onClick={() => {
              setError("");
              change(files.filter((_, index) => index !== i));
            }}
          >
            <X size={15} />
          </button>
        </span>
      ))}
      {error && <span role="alert">{error}</span>}
    </div>
  );
}
