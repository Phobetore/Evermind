import { Avatar } from "@/components/ui/Avatar";
import { wantSizes } from "@/lib/portraitSizes";
import { useWholePortrait } from "@/lib/wholePortraits";
import type { CharacterTile } from "@/types";
import { useState, type RefObject } from "react";

/** The picture of a card on the home page, which fills the box it is in. `box`: the card's own. */
export function CardPortrait({ character, box }: { character: CharacterTile; box: RefObject<HTMLElement | null> }) {
  const name = character.portrait ?? null;
  const whole = useWholePortrait(name, box);
  // The name of the whole portrait that is ready to be drawn: decoded, it takes the place of its small copy in one
  // frame, with nothing between the two.
  const [ready, setReady] = useState<string | null>(null);
  const taken = whole !== null && ready === name;
  return (
    <>
      {/* On a phone the copy made for the grid; from sm up the whole picture, which the copy of
          480 pixels would be drawn larger than. A card with no copy yet asks for them once its
          picture is shown, on any screen: a computer makes the ones a phone will use. */}
      {!taken && (
        <Avatar
          name={character.name}
          src={character.avatar_thumb_url ?? character.avatar_url}
          wideSrc={character.avatar_thumb_url ? (character.avatar_url ?? undefined) : undefined}
          alt=""
          loading="lazy"
          decoding="async"
          onLoad={character.avatar_thumb_url ? undefined : () => wantSizes(character)}
          rounded="rounded-none"
          className="h-full w-full text-7xl"
        />
      )}
      {whole !== null && (
        <Avatar
          key={name}
          name={character.name}
          src={whole}
          alt=""
          decoding="sync"
          // One that cannot be decoded leaves the small copy where it is.
          onLoad={(picture) => void picture.decode().then(() => setReady(name), () => {})}
          rounded="rounded-none"
          className={taken ? "h-full w-full" : "invisible absolute inset-0 h-full w-full"}
        />
      )}
    </>
  );
}
