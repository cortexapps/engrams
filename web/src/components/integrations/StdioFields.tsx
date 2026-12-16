import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export type Variable = [string, string];
export function variableIssue(rows: Variable[]) {
  const names = new Set<string>();
  for (const [name] of rows) {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name))
      return "Enter a variable name with letters, numbers and underscores. Start with a letter or underscore.";
    if (names.has(name))
      return "Use each variable name only once. Check settings and placeholders.";
    names.add(name);
  }
}

export function Variables({
  placeholder = false,
  rows,
  change,
}: {
  placeholder?: boolean;
  rows: Variable[];
  change: (next: Variable[]) => void;
}) {
  const item = placeholder ? "placeholder" : "variable";
  return (
    <fieldset className="grid gap-2">
      <legend>{placeholder ? "Credential placeholders" : "Non-secret settings"}</legend>
      <p className="text-xs text-muted-foreground">
        {placeholder
          ? "Use a dummy value if the server requires a token to start. The host adds real credentials to authorized HTTPS requests."
          : "The process can read these values. Keep secrets out of settings and arguments."}
      </p>
      {rows.map(([name, value], i) => (
        <div className="flex gap-2" key={i}>
          <Input
            aria-label={item + " name " + (i + 1)}
            placeholder={placeholder ? "API_TOKEN" : "LOG_LEVEL"}
            value={name}
            onChange={(e) =>
              change(rows.map((row, j) => (j === i ? [e.target.value, value] : row)))
            }
          />
          <Input
            aria-label={item + " value " + (i + 1)}
            placeholder={placeholder ? "dummy" : "info"}
            value={value}
            onChange={(e) => change(rows.map((row, j) => (j === i ? [name, e.target.value] : row)))}
          />
          <Button
            type="button"
            variant="ghost"
            aria-label={"Remove " + item + " " + (i + 1)}
            onClick={() => change(rows.filter((_, j) => i !== j))}
          >
            ×
          </Button>
        </div>
      ))}
      <Button type="button" variant="outline" onClick={() => change([...rows, ["", ""]])}>
        Add {item}
      </Button>
    </fieldset>
  );
}

export function Arguments({
  args,
  change,
}: {
  args: string[];
  change: (values: string[]) => void;
}) {
  return (
    <fieldset className="grid gap-2">
      <legend>Arguments</legend>
      <p className="text-xs text-muted-foreground">
        Enter one argument per row. Spaces stay within the argument. Omit shell quotes.
      </p>
      {args.map((arg, i) => (
        <div className="flex gap-2" key={i}>
          <Input
            aria-label={"Argument " + (i + 1)}
            value={arg}
            onChange={(e) => change(args.map((a, j) => (j === i ? e.target.value : a)))}
          />
          <Button
            type="button"
            variant="ghost"
            aria-label={"Remove argument " + (i + 1)}
            onClick={() => change(args.filter((_, j) => i !== j))}
          >
            ×
          </Button>
        </div>
      ))}
      <Button
        type="button"
        variant="outline"
        disabled={args.length >= 128}
        onClick={() => change([...args, ""])}
      >
        Add argument
      </Button>
    </fieldset>
  );
}
