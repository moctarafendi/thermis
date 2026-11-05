"""Generates docs/database.md's Mermaid ERD from apps/backend-api/prisma/schema.prisma."""
import re, sys
src = open("apps/backend-api/prisma/schema.prisma").read()
enums = set(re.findall(r"^enum (\w+)", src, re.M))
models = re.findall(r"^model (\w+) \{(.*?)^\}", src, re.M | re.S)
names = {m for m, _ in models}
lines, rels = ["erDiagram"], []
for name, body in models:
    lines.append(f"  {name} {{")
    for raw in body.splitlines():
        l = raw.strip()
        if not l or l.startswith("//") or l.startswith("@@"):
            continue
        parts = l.split()
        field, typ = parts[0], parts[1]
        base = typ.rstrip("?[]")
        if base in names:
            m = re.search(r"@relation\((?:\"\w+\",\s*)?fields:", l)
            if m:
                card = "|o" if typ.endswith("?") else "||"
                # owning side: many-to-one unless the FK column is @unique
                fk = re.search(r"fields: \[(\w+)", l).group(1)
                unique = re.search(rf"^\s*{fk}\s+\S+.*@(unique|id)", body, re.M)
                rels.append(f"  {base} {card}--{'o|' if unique else 'o{'} {name} : {field}")
            continue
        kind = "PK" if "@id" in l else ("FK" if field.endswith("Id") and base == "String" else ("UK" if "@unique" in l else ""))
        t = base if base not in enums else f"enum_{base}"
        if typ.endswith("[]"):
            t += "_list"
        lines.append(f"    {t} {field}{(' ' + kind) if kind else ''}")
    lines.append("  }")
print("\n".join(lines + sorted(set(rels))))
