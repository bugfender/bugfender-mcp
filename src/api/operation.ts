import { z } from "zod";
import document from "./backend.openapi.json" with { type: "json" };
import type { paths } from "./backend.gen.js";

type Method = "get" | "put";
type Route<M extends Method> = { [P in keyof paths]: paths[P] extends Record<M, { parameters: unknown }> ? P : never }[keyof paths];
type Fields<T> = [NonNullable<T>] extends [never] ? {} : NonNullable<T>;
type Input<P extends keyof paths, M extends Method> = NonNullable<paths[P][M]> extends { parameters: { path?: infer A; query?: infer B } } ? Fields<A> & Fields<B> : never;
type Shape<T> = { [K in keyof T as K extends "id" ? "app_id" : K]-?: undefined extends T[K] ? z.ZodOptional<z.ZodType<Exclude<T[K], undefined>>> : z.ZodType<T[K]> };
type Schema = Parameters<typeof z.fromJSONSchema>[0];
type Parameter = { name: string; in: string; required?: boolean; description?: string; style?: string; explode?: boolean; schema: Schema };
const routes = document.paths as unknown as Record<string, Partial<Record<Method, { parameters?: Parameter[] }>>>;

// Swag emits Go enum names alongside their wire values; some schemas repeat the value list.
export function namedIssueEnum(key: "schema.IssueStatus" | "schema.IssueType") {
  const schema = document.components.schemas[key];
  const values = [...new Set(schema.enum)];
  const names = schema["x-enum-varnames"].map(name => name === "UserFeedback" ? "feedback" :
    name.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase());
  if (!names.length || names.length !== values.length || new Set(names).size !== names.length) {
    throw new Error(`Invalid enum metadata: ${key}`);
  }
  const numbers = new Map(names.map((name, i) => [name, values[i]]));
  return { input: z.enum(names), value(name: string) {
    const value = numbers.get(name);
    if (value === undefined) throw new Error(`Invalid ${key}: ${name}`);
    return value;
  } };
}

// Both the runtime validators and their inferred TS types come from the same Go operation.
export function operation<P extends Route<M>, M extends Method = "get">(route: P, method: M = "get" as M) {
  const op = routes[route]?.[method];
  if (!op) throw new Error(`Missing backend operation: ${method} ${route}`);
  const fields: Record<string, z.ZodType> = {};
  for (const p of op.parameters ?? []) {
    if (p.in !== "path" && p.in !== "query") throw new Error(`Unsupported parameter location: ${p.in}`);
    const name = p.in === "path" && p.name === "id" ? "app_id" : p.name;
    if (Object.hasOwn(fields, name)) throw new Error(`Duplicate parameter: ${route} ${name}`);
    if (!p.schema || typeof p.schema !== "object") throw new Error(`Missing parameter schema: ${route} ${name}`);
    // Defaults belong to the backend. Do not send an omitted optional field.
    const { default: _default, ...schema } = p.schema;
    const scalar = (type: unknown) => ["string", "number", "integer", "boolean"].includes(String(type));
    const repeated = p.in === "query" && schema.type === "array" && schema.items && typeof schema.items === "object"
      && "type" in schema.items && scalar(schema.items.type) && p.explode !== false;
    const nullableScalar = Array.isArray(schema.type) && schema.type.length === 2
      && schema.type.includes("null") && schema.type.some(scalar);
    if ((!scalar(schema.type) && !nullableScalar && !repeated) || (p.style && p.style !== (p.in === "path" ? "simple" : "form"))) {
      throw new Error(`Unsupported OpenAPI parameter encoding: ${route} ${name}`);
    }
    // Zod's converter restricts date-time to UTC; the backend accepts all RFC3339 offsets.
    const validator = schema.format === "date-time"
      ? z.fromJSONSchema({ ...schema, format: undefined }).pipe(z.iso.datetime({ offset: true }))
      : z.fromJSONSchema(schema);
    fields[name] = (p.required ? validator : validator.optional()).describe(p.description ?? name.replaceAll("_", " "));
  }
  return { route, fields: fields as Shape<Input<P, M>> };
}
