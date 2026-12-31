import { useState } from "react";
import type React from "react";

function parseLines(text: string): string[] {
  return text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/**
 * A textarea over a list of lines.
 *
 * The list has no room for the empty line Enter just opened or for a trailing space, so rendering the
 * list back on every keystroke swallowed both. The raw text is shown for as long as it still means the
 * current list; a change from elsewhere (a quick switch, another record) makes it differ and wins.
 */
export function LinesTextarea({
  lines,
  onLinesChange,
  ...props
}: Omit<React.TextareaHTMLAttributes<HTMLTextAreaElement>, "defaultValue" | "onBlur" | "onChange" | "value"> & {
  lines: string[];
  onLinesChange: (lines: string[]) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const stored = lines.join("\n");
  const current = text !== null && parseLines(text).join("\n") === parseLines(stored).join("\n");
  return (
    <textarea
      {...props}
      value={current ? text : stored}
      onBlur={() => setText(null)}
      onChange={(event) => {
        setText(event.target.value);
        onLinesChange(parseLines(event.target.value));
      }}
    />
  );
}
