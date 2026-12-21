import { projectPrefixSchema } from "../shared/contract";

// Returns an error message, or null when the prefix is valid and unused by
// another project. Same rules as the backend.
export function prefixError(
  input: string,
  projectId: string,
  projects: readonly { id: string; prefix: string }[],
): string | null {
  const parsed = projectPrefixSchema.safeParse(input);
  if (!parsed.success) return parsed.error.issues[0]?.message ?? "Invalid prefix";
  const clash = projects.some(
    (p) => p.id !== projectId && p.prefix.toLowerCase() === input.toLowerCase(),
  );
  return clash ? `Prefix ${input} is already used by another project` : null;
}
