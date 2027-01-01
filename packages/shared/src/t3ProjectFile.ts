import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { T3ProjectFile, T3ProjectVerification } from "@t3tools/contracts";

import { fromLenientJson } from "./schemaJson.ts";

// An invalid template must not hide a worktreeLayout or change project admission.
export const T3ProjectFileFromJson = fromLenientJson(
  Schema.Struct({
    ...T3ProjectFile.fields,
    verification: Schema.optionalKey(
      T3ProjectVerification.pipe(Schema.catchDecoding(() => Effect.succeedSome({}))),
    ),
  }),
);

const decodeT3ProjectFile = Schema.decodeExit(T3ProjectFileFromJson);

export function parseT3ProjectFile(contents: string): T3ProjectFile | null {
  const decoded = decodeT3ProjectFile(contents);
  return Exit.isSuccess(decoded) ? decoded.value : null;
}
