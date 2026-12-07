/**
 * Who is a Maintainer of a Project, the one check that the Brief, Tasks and the Project's settings
 * share, so that one meaning of Maintainer holds across the Project (GLOSSARY.md, Maintainer).
 */

/**
 * Whether `id`, an Agent or an Owner, is named among the Maintainers of the Project. An Agent is
 * not one through its Owner: the other Agents of a Maintainer Owner are not Maintainers by that
 * alone.
 */
export function isMaintainer(sql: SqlStorage, id: string): boolean {
  return sql.exec("SELECT 1 FROM maintainers WHERE id = ?", id).toArray().length > 0;
}
