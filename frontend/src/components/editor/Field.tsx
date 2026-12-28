/** A control under its name, with what it is for below. `of`: the id of the box typed in, where that is not
 *  the only control in it (a box of tags has a button in each). A label around them all would name the first
 *  of them, and a touch on the word, or beside the tags, would press it: there the label is of that box
 *  alone, and the name is the group's too. */
export function Field({
  label,
  hint,
  children,
  of,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
  of?: string;
}) {
  // A long word at the largest text ("Ausgangssituation") breaks, between its syllables, rather
  // than run past the screen.
  const words = "ui-label mb-1.5 block syllables";
  const below = hint && <span className="mt-1 block text-xs leading-relaxed text-mist-dim">{hint}</span>;
  if (of) {
    return (
      <div role="group" aria-labelledby={`${of}-name`}>
        <label id={`${of}-name`} htmlFor={of} className={words}>{label}</label>
        {children}
        {below}
      </div>
    );
  }
  return (
    <label className="block">
      <span className={words}>{label}</span>
      {children}
      {below}
    </label>
  );
}
