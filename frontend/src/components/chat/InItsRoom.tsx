import { clsx } from "clsx";

/** A line of words, `said`. With `room`, the words it stands in for a moment: they keep their place under it, unseen and
 *  unread, so that nothing around the line moves for so short a time. */
export function InItsRoom({ said, room, className, ...rest }: {
  said: string;
  room: string | null;
  className: string;
  id?: string;
  [data: `data-${string}`]: unknown;
}) {
  return (
    <p
      {...rest}
      data-room={room ?? undefined}
      className={clsx(className, room !== null && "grid before:invisible before:content-[attr(data-room)] before:[grid-area:1/1]")}
    >
      {room === null ? said : <span className="[grid-area:1/1]">{said}</span>}
    </p>
  );
}
