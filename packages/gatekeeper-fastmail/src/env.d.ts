declare namespace Cloudflare {
  interface Env {
    /** This Worker's public base URL, `<origin>/gatekeeper/<slug>`. The deploy sets it. */
    BASE_URL?: string;
    /** The AI Gateway PDF reading goes through; the deploy sets it. Unset, it goes through none. */
    CF_AI_GATEWAY?: string;
    /** `false` to read no page with a vision model, so a scanned PDF has no text. See `pdfConverter()`. */
    PDF_OCR?: string | boolean;
    /**
     * How new-mail hooks learn of new mail: `poll` (the default) reads Fastmail every minute;
     * `push` has Fastmail push to `<BASE_URL>/push/...`, which Cloudflare Access must let through.
     */
    FASTMAIL_HOOK_DELIVERY?: string;
    /** How many model calls one PDF's text may have in flight. See `pdfConverter()`. */
    PDF_OCR_CALLS?: string | number;
  }
}
