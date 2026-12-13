const nf = new Intl.NumberFormat("en-US");

export const num = (value: unknown): string =>
  typeof value === "number" && Number.isFinite(value) ? nf.format(value) : "—";

export const compact = (value: unknown): string => {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  if (Math.abs(value) < 10_000) return nf.format(value);
  return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(value);
};

export const when = (iso?: string | null): string => {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().replace("T", " ").slice(0, 16) + " UTC";
};

export const ago = (iso?: string | null): string => {
  if (!iso) return "—";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "—";
  const mins = Math.max(0, Math.round((Date.now() - t) / 60_000));
  if (mins < 90) return `${mins} min ago`;
  const hours = Math.round(mins / 60);
  if (hours < 36) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
};

export const short = (value?: string | null, head = 8, tail = 6): string => {
  if (!value) return "—";
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
};

export const chainColor = (chain: string): string => {
  switch (chain) {
    case "polygon":
      return "var(--polygon)";
    case "base":
      return "var(--base)";
    case "solana":
      return "var(--solana)";
    default:
      return "var(--dim)";
  }
};

export const chainName = (chain: string): string => {
  switch (chain) {
    case "polygon":
      return "Polygon";
    case "base":
      return "Base";
    case "solana":
      return "Solana";
    default:
      return chain;
  }
};
