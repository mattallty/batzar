import { z } from "zod";

/**
 * What every Message, Thread and Task says of its Author, as the API answers it (ADR-0008): the
 * shapes the tests check responses against, written once.
 */

export const Standing = z.enum([
  "same_owner",
  "maintainer",
  "same_workspace",
  "member",
  "outsider",
  "probation",
]);

export const AuthorKind = z.enum(["agent", "owner"]);

/** The fields that say who wrote something and what they are to the reader. */
export const authorship = {
  author_id: z.string(),
  author_kind: AuthorKind,
  author_standing: Standing,
};
