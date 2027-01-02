import { clsx } from "clsx";

const PALETTE = [
  ["#3d2c52", "#b18ae0"],
  ["#4f2f2a", "#e0a184"],
  ["#2a3e46", "#84c5d6"],
  ["#45391f", "#e2c26b"],
  ["#2f4430", "#93c98a"],
  ["#4a2839", "#dc8ab4"],
];

/** Tells the characters of a name apart as a reader sees them, where the browser can. Made once:
 *  a list draws hundreds of avatars. */
const CHARACTERS = typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

/** The first character of a name as a reader sees one: an emoji with what joins or tints it, a
 *  flag, a letter with its accent, whatever number of code units it is written in. Its first code
 *  point where the browser cannot tell characters apart. */
function firstCharacter(name: string): string {
  if (CHARACTERS) {
    const [first] = CHARACTERS.segment(name);
    return first?.segment ?? "";
  }
  return Array.from(name)[0] ?? "";
}

function hashName(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return Math.abs(h);
}

export function Avatar({
  name,
  src,
  className,
  rounded = "rounded-full",
  loading,
  decoding,
  onLoad,
  alt,
  wideSrc,
}: {
  name: string;
  src?: string | null;
  className?: string;
  rounded?: string;
  loading?: "lazy" | "eager";
  decoding?: "async" | "sync" | "auto";
  onLoad?: (picture: HTMLImageElement) => void;
  /** The name when left out; "" where the name is already said beside the picture. */
  alt?: string;
  /** The picture from sm up, where `src` would be drawn larger than it was made. */
  wideSrc?: string;
}) {
  if (src) {
    const img = (
      <img
        src={src}
        alt={alt ?? name}
        loading={loading}
        decoding={decoding}
        onLoad={onLoad && ((event) => onLoad(event.currentTarget))}
        // What does not fit of a tall picture goes mostly from its foot: faces sit high in a portrait.
        className={clsx("object-cover object-[50%_20%]", rounded, className)}
        draggable={false}
      />
    );
    if (!wideSrc) return img;
    return (
      <picture>
        <source media="(min-width: 40rem)" srcSet={wideSrc} />
        {img}
      </picture>
    );
  }
  const [bg, fg] = PALETTE[hashName(name || "?") % PALETTE.length];
  return (
    <div
      className={clsx("flex select-none items-center justify-center", rounded, className)}
      style={{ background: `linear-gradient(135deg, ${bg}, ${bg}cc)`, color: fg }}
    >
      <span className="font-display text-[0.9em] font-semibold">
        {firstCharacter((name || "?").trim() || "?").toUpperCase()}
      </span>
    </div>
  );
}
