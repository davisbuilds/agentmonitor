const OPEN_TAG = '<turn_aborted>';
const CLOSE_TAG = '</turn_aborted>';
// WHY: The element opens the only text block, so scanning a large tool result past its start finds nothing.
const PREFIX_CHARS = 128;

function holdsOnlyAbortElement(alias: string): string {
  const content = `${alias}.content`;
  const body = `trim(json_extract(${content}, '$[0].text'), ' ' || char(9, 10, 13))`;
  return `instr(substr(${content}, 1, ${PREFIX_CHARS}), '${OPEN_TAG}') > 0
    AND json_valid(${content}) AND json_array_length(${content}) = 1
    AND json_extract(${content}, '$[0].type') = 'text'
    AND ${body} GLOB '${OPEN_TAG}*${CLOSE_TAG}'
    AND instr(${body}, '${CLOSE_TAG}') = length(${body}) - ${CLOSE_TAG.length - 1}`;
}

export function codexInterruptionCondition(alias: string): string {
  const pair = `${alias}_pair`;
  // WHY: Codex writes an abort's record at the abort point, so a user-role marker and a
  // developer-role notice for one abort sit at adjacent ordinals; the marker is the one counted.
  return `(CASE WHEN ${alias}.role IN ('user', 'developer')
    AND ${holdsOnlyAbortElement(alias)}
    AND (SELECT agent FROM browsing_sessions WHERE id = ${alias}.session_id) = 'codex'
    AND (${alias}.role = 'user' OR NOT EXISTS (
      SELECT 1 FROM messages ${pair}
      WHERE ${pair}.session_id = ${alias}.session_id
        AND ${pair}.ordinal IN (${alias}.ordinal - 1, ${alias}.ordinal + 1)
        AND ${pair}.role = 'user'
        AND ${holdsOnlyAbortElement(pair)}
    ))
    THEN 1 ELSE 0 END)`;
}
