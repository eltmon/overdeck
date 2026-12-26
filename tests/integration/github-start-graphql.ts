/**
 * PAN-7438: a reader of GraphQL queries that is just large enough for what Overdeck asks GitHub: aliases, arguments,
 * variables, inline and named fragments. An object that lacks a field throws its name, so a test sees a question
 * its made-up GitHub does not know.
 */
export type GraphqlArguments = Record<string, unknown>;
/** A field with arguments is a function of them. */
export interface GraphqlObject { [field: string]: ((args: GraphqlArguments) => unknown) | object | string | number | boolean | null | undefined }

interface Field { alias: string; name: string; args: GraphqlArguments; fields: Selection[] | null }
type Selection = Field | { spread: string } | { inline: Selection[]; type: string };

const TOKEN = /"(?:[^"\\]|\\.)*"|\.\.\.|-?\d+(?:\.\d+)?|\$?\w+|[{}()[\]:!=@]/g;

export function answerQuery(query: string, variables: GraphqlArguments, root: GraphqlObject): Record<string, unknown> {
  const tokens = query.replace(/#.*$/gm, '').match(TOKEN) ?? [];
  let at = 0;
  const take = (expected?: string): string => {
    const token = tokens[at];
    if (token === undefined || (expected !== undefined && token !== expected)) throw new Error(`expected ${expected ?? 'more'}, found ${token ?? 'the end'}`);
    at += 1;
    return token;
  };

  const value = (): unknown => {
    const token = take();
    if (token === '[') {
      const list: unknown[] = [];
      while (tokens[at] !== ']') list.push(value());
      take(']');
      return list;
    }
    if (token === '{') return named('}');
    if (token.startsWith('"')) return JSON.parse(token) as string;
    if (token.startsWith('$')) return variables[token.slice(1)];
    if (/^-?\d/.test(token)) return Number(token);
    return token === 'true' ? true : token === 'false' ? false : token === 'null' ? null : token;
  };
  const named = (end: string): GraphqlArguments => {
    const args: GraphqlArguments = {};
    while (tokens[at] !== end) {
      const name = take();
      take(':');
      args[name] = value();
    }
    take(end);
    return args;
  };
  const selections = (): Selection[] => {
    const found: Selection[] = [];
    take('{');
    while (tokens[at] !== '}') {
      if (tokens[at] === '...') {
        take();
        if (tokens[at] === 'on') {
          take();
          const type = take();
          found.push({ type, inline: selections() });
        } else found.push({ spread: take() });
        continue;
      }
      const alias = take();
      const name = tokens[at] === ':' ? (take(), take()) : alias;
      const args = tokens[at] === '(' ? (take(), named(')')) : {};
      found.push({ alias, name, args, fields: tokens[at] === '{' ? selections() : null });
    }
    take('}');
    return found;
  };

  const fragments = new Map<string, Selection[]>();
  let operation: Selection[] = [];
  while (at < tokens.length) {
    if (tokens[at] === 'fragment') {
      take();
      const name = take();
      at += 2; // on <type>
      fragments.set(name, selections());
      continue;
    }
    // `query name($a: String!)`: the types of the variables do not matter here.
    while (tokens[at] !== '{') take();
    operation = selections();
  }

  const read = (object: GraphqlObject, chosen: readonly Selection[]): Record<string, unknown> => {
    const answer: Record<string, unknown> = {};
    for (const selection of chosen) {
      if ('inline' in selection) {
        // An object that names its type gets only the fields of that one.
        if ((object.__typename ?? selection.type) === selection.type) Object.assign(answer, read(object, selection.inline));
      }
      else if ('spread' in selection) Object.assign(answer, read(object, fragments.get(selection.spread) ?? []));
      else {
        if (!(selection.name in object)) throw new Error(`no answer for the field ${selection.name}`);
        const found = object[selection.name];
        const result: unknown = typeof found === 'function' ? (found as (args: GraphqlArguments) => unknown)(selection.args) : found;
        const { fields } = selection;
        const inner = (item: unknown): unknown => (item === null || item === undefined || fields === null ? item ?? null : read(item as GraphqlObject, fields));
        answer[selection.alias] = Array.isArray(result) ? result.map(inner) : inner(result);
      }
    }
    return answer;
  };
  return read(root, operation);
}
