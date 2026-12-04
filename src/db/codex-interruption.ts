const OPEN_TAG = '<turn_aborted>';
const CLOSE_TAG = '</turn_aborted>';
// WHY: The element opens the only text block, so scanning a large tool result past its start finds nothing.
const PREFIX_CHARS = 128;

export function codexInterruptionCondition(alias: string): string {
  const content = `${alias}.content`;
  const body = `trim(json_extract(${content}, '$[0].text'), ' ' || char(9, 10, 13))`;
  return `(CASE WHEN ${alias}.role = 'user'
    AND instr(substr(${content}, 1, ${PREFIX_CHARS}), '${OPEN_TAG}') > 0
    AND json_valid(${content}) AND json_array_length(${content}) = 1
    AND json_extract(${content}, '$[0].type') = 'text'
    AND ${body} GLOB '${OPEN_TAG}*${CLOSE_TAG}'
    AND instr(${body}, '${CLOSE_TAG}') = length(${body}) - ${CLOSE_TAG.length - 1}
    AND (SELECT agent FROM browsing_sessions WHERE id = ${alias}.session_id) = 'codex'
    THEN 1 ELSE 0 END)`;
}
