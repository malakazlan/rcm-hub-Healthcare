/** The name of an operation, and the form of every permission: `area.verb`. */
export const codePattern = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
/** As many as the signed head of a scope holds: an operation is the purpose of a job. */
const longest = 63;
/** The form in which a log line takes a name: one that is longer would be dropped from it. */
const mostParts = 4;
const longestPart = 32;

/** What is wrong with the name of an operation. */
export function nameProblems(name: unknown): string[] {
  if (typeof name !== 'string' || !codePattern.test(name)) {
    return [
      'its name is not of the form area.verb; write small letters, digits and underscores, with a dot between the parts',
    ];
  }
  const parts = name.split('.');
  return [
    ...(name.length > longest
      ? [`its name is longer than ${String(longest)} characters; shorten it`]
      : []),
    ...(parts.length > mostParts
      ? ['its name has more than four parts; write area.verb, with two parts more at most']
      : []),
    ...(parts.some((part) => part.length > longestPart)
      ? [`a part of its name is longer than ${String(longestPart)} characters; shorten the part`]
      : []),
    ...(name.includes('__')
      ? ['its name holds two underscores in a row; write one: two stand for a dot in a tool name']
      : []),
  ];
}

const asTool = (name: string): string => name.replaceAll('.', '__');

/** The name of an operation as a tool name, which may hold no dot. */
export function toolName(name: string): string {
  if (nameProblems(name).length > 0) throw new Error('This is not the name of an operation.');
  return asTool(name);
}

/** The operation a tool name stands for. */
export function operationName(toolName: string): string {
  // A part begins with a letter and may end with an underscore: of three in a row, the
  // last two are the dot.
  const name = toolName.replaceAll(/__(?=[a-z])/g, '.');
  if (nameProblems(name).length > 0 || asTool(name) !== toolName) {
    throw new Error('This is not the tool name of an operation.');
  }
  return name;
}
