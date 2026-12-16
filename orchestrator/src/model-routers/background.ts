import { z } from "zod";

import { isSessionIdentifier } from "./registry.ts";

// PostgreSQL text cannot contain NUL. UTF-8 encoding replaces lone surrogates with U+FFFD.
export const backgroundIdentifier = z
  .string()
  .refine(isSessionIdentifier)
  .refine((value) => !/[\0\p{Surrogate}]/u.test(value));
