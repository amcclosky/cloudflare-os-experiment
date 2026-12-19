// Reading a PDF attachment's text, with upstream's PDF reader: the one Google's gatekeeper reads
// Drive files and Gmail attachments with (`gatekeeper-google/src/drive-pdf.ts`). It converts a PDF
// with text through Workers AI, and has the pages without text drawn by the PDF renderer and read
// by a vision model. It is imported from Google's package, which does not export it as an API, so
// a pin move that changes it is caught by this package's type check and tests, not by upstream.

export {
  pdfConverter, pdfUpload, releasedAtEnd, TranscriptionRefusal,
  type PdfConverter, type PdfRangeReader, type PdfRead,
} from "@gadgets/google-gatekeeper/src/drive-pdf";
export { forwardRangeReader, type PdfOpener } from "@gadgets/google-gatekeeper/src/pdf-forward-reader";
import type { PdfSource } from "@gadgets/google-gatekeeper/src/drive-pdf";

/**
 * Fastmail's words for what the reader fails with. Upstream's reader names its log lines and
 * call counts only by its own two sources, so a Fastmail PDF is logged and counted as a Gmail
 * attachment's (`gatekeeper.google.gmail.pdf`); the words an agent sees are Fastmail's.
 */
export const FASTMAIL_PDF: PdfSource = {
  name: "gmail",
  conversionFailed: "The Fastmail attachment could not be converted from PDF.",
  transcriptionFailed: "The Fastmail attachment's PDF could not be transcribed.",
  changed: "The Fastmail attachment changed while it was being read; read it again.",
};

/**
 * How long a read of an attachment's bytes may wait with none arriving while it is converted,
 * as Gmail's `PDF_FIRST_READ`. Once there is a text, the reader times its own reads.
 */
const FIRST_READ_IDLE_MS = 60_000;

/** A read of an attachment's bytes, given up when none arrive within {@link FIRST_READ_IDLE_MS}. */
export function readOrStall(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  let clock!: ReturnType<typeof setTimeout>;
  const stalled = new Promise<never>((_, reject) => {
    clock = setTimeout(
      () => reject(new Error("The attachment stopped arriving while it was being read; read it again.")),
      FIRST_READ_IDLE_MS);
  });
  return Promise.race([reader.read(), stalled]).finally(() => clearTimeout(clock));
}

/** Whether an attachment is a PDF by its type or its name, as Gmail's `readPdf()` decides. */
export function isPdf(type: string, name: string | null): boolean {
  return /^\s*application\/pdf\s*(;|$)/i.test(type) || /\.pdf$/i.test(name ?? "");
}
